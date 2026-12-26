/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#ifndef mozilla_zen_CefAccessibility_h
#define mozilla_zen_CefAccessibility_h

#include "CefAccessibilityTree.h"
#include "mozilla/RefPtr.h"
#include "mozilla/a11y/DocAccessibleParent.h"
#include "mozilla/dom/Element.h"
#include "mozilla/zen/EngineDocument.h"
#include "nsCOMPtr.h"
#include "nsITimer.h"

namespace zen {

class CefView;
namespace cefhost {
struct InMessage;
}

/**
 * @brief Shows a Blink page to assistive technology.
 *
 * The host sends Chromium's accessibility trees. AxModel turns them into a
 * Gecko tree; this feeds a DocAccessibleParent with what changed, as a
 * content process would, so platform code (ATK), text and table logic are
 * Gecko's own. Everything DocAccessibleParent is given comes from an
 * AxDocument, never from the host's data directly: it takes invalid input
 * for a hostile content process and there is none to kill here.
 *
 * A CefView has one only while accessibility runs. Main thread.
 */
class CefAccessibility final : public EngineDocument {
 public:
  NS_INLINE_DECL_REFCOUNTING(CefAccessibility)

  explicit CefAccessibility(CefView* aView) : mView(aView) {}

  /** Calls UpdateAccessibility and SendCaretBrowsing when Gecko's
   * accessibility service or the caret browsing pref changes. */
  static void Watch(CefView* aView);
  static void Unwatch(CefView* aView);
  /** Whether assistive technology (or a test) uses accessibility now. */
  static bool IsWanted();
  static bool CaretBrowsing();

  void HandleUpdate(cefhost::InMessage& aMsg);
  /** Something the tree depends on changed: size or visibility. */
  void ScheduleUpdate();
  void PlaceholderChanged();
  void Shutdown();

  // EngineDocument
  Element* OwnerElement() const override { return mOwner; }
  DocAccessibleParent* Document() const override;
  bool IsShown() const override;
  void GetDocumentURL(nsACString& aURL) const override;
  void RestoreFocus() override;
  // Focusing the owner can run script. This keeps itself alive meanwhile, and
  // callers don't use it afterwards.
  MOZ_CAN_RUN_SCRIPT_BOUNDARY void TakeFocus(uint64_t aID) override;
  void DoAction(uint64_t aID) override;
  void ScrollTo(uint64_t aID, uint32_t aScrollType) override;
  void SetNumericValue(uint64_t aID, double aValue) override;
  void ReplaceText(uint64_t aID, const nsAString& aText) override;
  void SetTextSelection(uint64_t aStartID, int32_t aStartOffset,
                        uint64_t aEndID, int32_t aEndOffset) override;

 private:
  ~CefAccessibility() override { MOZ_ASSERT(!mDoc && !mOwner); }

  void Arm(uint32_t aDelayMs);
  void Update();
  void CreateDocument();
  void DestroyDocument();
  void SetOwner(Element* aOwner);
  /** Turns aOld's accessibles into mCurrent's. */
  void ApplyChanges(const AxDocument& aOld);
  void FireHostEvents(const nsTArray<AxEvent>& aEvents);
  void FireFocus(bool aForce);
  void FireCaret(bool aForce);
  bool HasFocus() const;
  /** The page's node behind an accessible, for actions; false: none. */
  bool Target(uint64_t aID, uint32_t& aTree, int32_t& aNode) const;
  void SendAction(uint32_t aAction, uint64_t aID, int32_t aStart = 0,
                  const nsAString& aText = u""_ns);

  CefView* mView;  // owns this; null after Shutdown
  AxModel mModel;
  nsTArray<uint8_t> mStream;  // received so far
  nsCOMPtr<nsITimer> mTimer;
  bool mArmed = false;
  double mCostMs = 0;  // of the last update

  RefPtr<DocAccessibleParent> mDoc;
  RefPtr<Element> mOwner;        // registered as mDoc's element
  RefPtr<AxDocument> mCurrent;   // what mDoc has
  uint64_t mFocusSent = 0;
  bool mFocusIsSent = false;
  uint32_t mFocusRetries = 0;
  AxPoint mAnchorSent, mCaretSent;
};

}  // namespace zen

#endif  // mozilla_zen_CefAccessibility_h
