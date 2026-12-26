/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "HostSpelling.h"

#include <dirent.h>
#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>

#include <fstream>
#include <iterator>

#include "HostCommon.h"

namespace dhyana {

namespace {

HOST_GLOBAL std::string gLanguage;

// "en-US" for "en-US-10-2.bdic": Chromium's names end in a version.
std::string LanguageOf(const std::string& aFile) {
  const std::string ext = ".bdic";
  if (aFile.size() <= ext.size() ||
      aFile.compare(aFile.size() - ext.size(), ext.size(), ext) != 0) {
    return "";
  }
  size_t minor = aFile.rfind('-');
  if (minor == std::string::npos || minor == 0) return "";
  size_t major = aFile.rfind('-', minor - 1);
  return major == std::string::npos ? "" : aFile.substr(0, major);
}

std::string ReadAll(const std::string& aPath) {
  std::ifstream in(aPath, std::ios::binary);
  return {std::istreambuf_iterator<char>(in), std::istreambuf_iterator<char>()};
}

// Chromium deletes a damaged file and downloads it, so write it in one go.
bool Install(const std::string& aFrom, const std::string& aTo) {
  std::string data = ReadAll(aFrom);
  if (data.empty()) return false;
  if (ReadAll(aTo) == data) return true;
  std::string part = aTo + ".part";
  std::ofstream out(part, std::ios::binary | std::ios::trunc);
  out << data;
  out.close();
  return out && rename(part.c_str(), aTo.c_str()) == 0;
}

}  // namespace

void InstallDictionary() {
  std::string from = gConfig.exeDir + "/dictionaries";
  std::string to = gConfig.rootCache + "/Dictionaries";
  // Another kind of English would mark right words as wrong, but a plain "en"
  // is en-US in Gecko as well.
  std::string wanted =
      gConfig.locale.empty() || gConfig.locale == "en" ? "en-US" : gConfig.locale;
  std::string file;
  if (DIR* dir = opendir(from.c_str())) {
    while (dirent* entry = readdir(dir)) {
      if (LanguageOf(entry->d_name) == wanted) file = entry->d_name;
    }
    closedir(dir);
  }
  if (file.empty()) {
    Log(1, "no spelling dictionary for %s", wanted.c_str());
    return;
  }
  if ((mkdir(to.c_str(), 0700) != 0 && errno != EEXIST) ||
      !Install(from + "/" + file, to + "/" + file)) {
    Log(0, "cannot install %s: %s", file.c_str(), strerror(errno));
    return;
  }
  gLanguage = wanted;
}

const std::string& SpellingLanguage() { return gLanguage; }

}  // namespace dhyana
