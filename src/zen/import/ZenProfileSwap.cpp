/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "ZenProfileSwap.h"

#include "nsCOMArray.h"
#include "nsCOMPtr.h"
#include "nsIDirectoryEnumerator.h"
#include "nsIFile.h"
#include "nsPrintfCString.h"
#include "nsString.h"
#include "prinrval.h"
#include "prthread.h"

#if defined(XP_WIN)
#include <windows.h>
#elif defined(XP_UNIX)
#include <errno.h>
#include <fcntl.h>
#include <unistd.h>
#endif

namespace zen {

NS_IMPL_ISUPPORTS(ZenProfileSwap, nsIZenProfileSwap)

namespace {

constexpr auto kImportDir = u"zen-import"_ns;
constexpr auto kStagedDir = u"staged"_ns;
constexpr auto kPreviousDir = u"previous"_ns;

constexpr auto kReady = u"ready"_ns;
constexpr auto kMovingIn = u"moving-in"_ns;
constexpr auto kApplied = u"applied"_ns;
constexpr auto kAppliedAgain = u"applied-again"_ns;
constexpr auto kRollingBack = u"rolling-back"_ns;
constexpr auto kReverted = u"reverted"_ns;
constexpr auto kFailed = u"failed"_ns;

// What belongs to the folder rather than to the data in it: the lock this
// process holds, and which build last ran here.
bool StaysInPlace(const nsAString& aName) {
  return aName.Equals(kImportDir) || aName.EqualsLiteral("lock") ||
         aName.EqualsLiteral(".parentlock") ||
         aName.EqualsLiteral("parent.lock") ||
         aName.EqualsLiteral("compatibility.ini");
}

nsCOMPtr<nsIFile> Child(nsIFile* aDir, const nsAString& aName) {
  nsCOMPtr<nsIFile> file;
  if (NS_FAILED(aDir->Clone(getter_AddRefs(file))) ||
      NS_FAILED(file->Append(aName))) {
    return nullptr;
  }
  return file;
}

bool Exists(const nsCOMPtr<nsIFile>& aFile) {
  bool exists = false;
  if (!aFile) {
    return false;
  }
  if (NS_SUCCEEDED(aFile->Exists(&exists)) && exists) {
    return true;
  }
  // A link that leads nowhere is still something in the way.
  bool isLink = false;
  return NS_SUCCEEDED(aFile->IsSymlink(&isLink)) && isLink;
}

nsresult Move(nsIFile* aFile, nsIFile* aToDir, const nsAString& aName) {
  nsresult rv = NS_OK;
  // On Windows, a virus scanner may have a file open for a moment.
  for (int attempt = 0; attempt < 5; attempt++) {
    if (attempt) {
      PR_Sleep(PR_MillisecondsToInterval(100));
    }
    nsCOMPtr<nsIFile> file;
    MOZ_TRY(aFile->Clone(getter_AddRefs(file)));
    rv = file->MoveTo(aToDir, aName);
#if defined(XP_WIN)
    if (NS_SUCCEEDED(rv)) {
      break;
    }
#else
    break;
#endif
  }
  return rv;
}

nsresult MoveNumbered(nsIFile* aFile, nsIFile* aToDir, const nsAString& aName) {
  nsAutoString target(aName);
  for (int i = 1; Exists(Child(aToDir, target)); i++) {
    target.Assign(aName);
    target.AppendLiteral(".");
    target.AppendInt(i);
  }
  return Move(aFile, aToDir, target);
}

/**
 * Moves everything in a folder to another one. Something of the same name
 * there is never replaced: it goes to aAsideDir, or without one, what is moved
 * gets a number.
 */
nsresult MoveAll(nsIFile* aFromDir, nsIFile* aToDir,
                 nsIFile* aAsideDir = nullptr) {
  if (!Exists(aFromDir)) {
    return NS_OK;
  }
  nsCOMPtr<nsIDirectoryEnumerator> entries;
  MOZ_TRY(aFromDir->GetDirectoryEntries(getter_AddRefs(entries)));
  nsCOMArray<nsIFile> files;
  nsCOMPtr<nsIFile> file;
  while (NS_SUCCEEDED(entries->GetNextFile(getter_AddRefs(file))) && file) {
    files.AppendObject(file);
  }
  entries->Close();

  for (nsIFile* entry : files) {
    nsAutoString name;
    MOZ_TRY(entry->GetLeafName(name));
    if (StaysInPlace(name)) {
      continue;
    }
    nsCOMPtr<nsIFile> inTheWay = aAsideDir ? Child(aToDir, name) : nullptr;
    if (Exists(inTheWay)) {
      MOZ_TRY(MoveNumbered(inTheWay, aAsideDir, name));
    }
    MOZ_TRY(MoveNumbered(entry, aToDir, name));
  }
  return NS_OK;
}

class Swap {
 public:
  explicit Swap(nsIFile* aProfileDir)
      : mProfile(aProfileDir),
        mDir(Child(aProfileDir, kImportDir)),
        mStaged(mDir ? Child(mDir, kStagedDir) : nullptr),
        mPrevious(mDir ? Child(mDir, kPreviousDir) : nullptr) {}

  bool IsNeeded() { return mStaged && mPrevious && Exists(mDir); }

  bool Run() {
    if (Has(kReady)) {
      if (!Exists(mStaged) || NS_FAILED(EnsureDir(mPrevious)) ||
          NS_FAILED(MoveAll(mProfile, mPrevious))) {
        // Nothing new is in place yet, so the old files only go back.
        if (NS_SUCCEEDED(MoveAll(mPrevious, mProfile))) {
          Mark(kReady, kFailed);
        }
        return false;
      }
      if (NS_FAILED(Mark(kReady, kMovingIn))) {
        MoveAll(mPrevious, mProfile);
        return false;
      }
    }
    if (Has(kMovingIn)) {
      if (NS_SUCCEEDED(MoveAll(mStaged, mProfile, mPrevious))) {
        Mark(kMovingIn, kApplied);
      } else {
        Mark(kMovingIn, kRollingBack);
        RollBack();
      }
      return true;
    }
    if (Has(kApplied)) {
      // The first start with the new files didn't get to a window. It may
      // have been stopped on purpose, so it gets another chance.
      Mark(kApplied, kAppliedAgain);
      return false;
    }
    if (Has(kAppliedAgain)) {
      Mark(kAppliedAgain, kRollingBack);
    }
    if (Has(kRollingBack)) {
      RollBack();
      return true;
    }
    return false;
  }

 private:
  bool Has(const nsAString& aMarker) { return Exists(Child(mDir, aMarker)); }

  nsresult Mark(const nsAString& aFrom, const nsAString& aTo) {
    nsCOMPtr<nsIFile> marker = Child(mDir, aFrom);
    return marker ? Move(marker, mDir, aTo) : NS_ERROR_FAILURE;
  }

  static nsresult EnsureDir(nsIFile* aDir) {
    return Exists(aDir) ? NS_OK : aDir->Create(nsIFile::DIRECTORY_TYPE, 0700);
  }

  // Stays "rolling-back" when it can't be finished, to go on the next time.
  // "previous" is only emptied after the new files are all out of the way,
  // and a file that is already back would be taken for a new one. That is why
  // the folder is renamed in between.
  void RollBack() {
    nsCOMPtr<nsIFile> returning = Child(mDir, u"returning"_ns);
    if (!Exists(returning)) {
      if (NS_FAILED(EnsureDir(mStaged)) ||
          NS_FAILED(MoveAll(mProfile, mStaged)) ||
          NS_FAILED(Move(mPrevious, mDir, u"returning"_ns))) {
        return;
      }
    }
    if (NS_FAILED(MoveAll(returning, mProfile, mStaged))) {
      return;
    }
    returning->Remove(true);
    Mark(kRollingBack, kReverted);
  }

  nsCOMPtr<nsIFile> mProfile;
  nsCOMPtr<nsIFile> mDir;
  nsCOMPtr<nsIFile> mStaged;
  nsCOMPtr<nsIFile> mPrevious;
};

}  // namespace

bool ZenProfileSwap::MaybeApply(nsIFile* aProfileDir) {
  Swap swap(aProfileDir);
  return swap.IsNeeded() && swap.Run();
}

NS_IMETHODIMP
ZenProfileSwap::ApplyPending(nsIFile* aProfileDir, bool* aReplaced) {
  NS_ENSURE_ARG(aProfileDir);
  *aReplaced = MaybeApply(aProfileDir);
  return NS_OK;
}

NS_IMETHODIMP
ZenProfileSwap::IsInUse(nsIFile* aProfileDir, bool* aInUse) {
  NS_ENSURE_ARG(aProfileDir);
  *aInUse = false;
#if defined(XP_WIN)
  nsCOMPtr<nsIFile> lock = Child(aProfileDir, u"parent.lock"_ns);
  NS_ENSURE_STATE(lock);
  nsAutoString path;
  MOZ_TRY(lock->GetPath(path));
  // A running browser shares its lock file with nobody.
  HANDLE handle =
      CreateFileW(path.get(), GENERIC_READ,
                  FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                  nullptr, OPEN_EXISTING, 0, nullptr);
  if (handle == INVALID_HANDLE_VALUE) {
    *aInUse = GetLastError() == ERROR_SHARING_VIOLATION;
  } else {
    CloseHandle(handle);
  }
#elif defined(XP_UNIX)
  nsCOMPtr<nsIFile> lock = Child(aProfileDir, u".parentlock"_ns);
  NS_ENSURE_STATE(lock);
  nsAutoCString path;
  MOZ_TRY(lock->GetNativePath(path));
  int fd = open(path.get(), O_RDONLY | O_CLOEXEC);
  if (fd == -1) {
    return errno == ENOENT ? NS_OK : NS_ERROR_FILE_ACCESS_DENIED;
  }
  // Asks who would be in the way of a lock, without taking one.
  struct flock test = {};
  test.l_type = F_WRLCK;
  test.l_whence = SEEK_SET;
  if (fcntl(fd, F_GETLK, &test) == 0) {
    *aInUse = test.l_type != F_UNLCK;
  }
  close(fd);
#endif
  return NS_OK;
}

}  // namespace zen
