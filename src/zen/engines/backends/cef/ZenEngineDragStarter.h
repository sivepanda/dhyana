/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#ifndef mozilla_ZenEngineDragStarter_h_
#define mozilla_ZenEngineDragStarter_h_

#include "nsIZenEngineDragStarter.h"

namespace zen {

/// nsIZenEngineDragStarter
class ZenEngineDragStarter final : public nsIZenEngineDragStarter {
 public:
  NS_DECL_ISUPPORTS
  NS_DECL_NSIZENENGINEDRAGSTARTER

 private:
  ~ZenEngineDragStarter() = default;
};

}  // namespace zen

#endif
