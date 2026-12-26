/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#ifndef mozilla_ZenProfileSwap_h_
#define mozilla_ZenProfileSwap_h_

#include "nsIZenProfileSwap.h"

namespace zen {

/**
 * Replaces the files of a profile by those of a prepared copy, before anything
 * has opened them.
 *
 * Everything lives in the folder "zen-import" of the profile, so that each
 * step is a rename on one disk: "staged" has the new files, "previous" gets
 * the old ones. One marker file next to them says how far things are, and its
 * name is changed only when a step is complete. Every step can be repeated, so
 * an interrupted swap is carried on at the next startup.
 *
 *   ready ─> moving-in ─> applied ─> applied-again ─> rolling-back ─> reverted
 *                 └──────────────────────────────────────^
 *
 * ZenProfileImport.sys.mjs writes "ready", and turns "applied" into "done"
 * once a window works. "failed" is a swap that left everything as it was.
 */
class ZenProfileSwap final : public nsIZenProfileSwap {
 public:
  NS_DECL_ISUPPORTS
  NS_DECL_NSIZENPROFILESWAP

  /**
   * @returns whether the files in the profile are others than at the last
   *   startup, so that no cache about them may be used.
   */
  static bool MaybeApply(nsIFile* aProfileDir);

 private:
  ~ZenProfileSwap() = default;
};

}  // namespace zen

#endif
