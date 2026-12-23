/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "CefAccessibility.h"

#include <algorithm>

#include "ARIAMap.h"
#include "CefHostMessages.h"
#include "CefView.h"
#include "DhyanaHostProtocol.h"
#include "DocAccessible.h"
#include "mozilla/Preferences.h"
#include "mozilla/PresShell.h"
#include "mozilla/Services.h"
#include "mozilla/StaticPtr.h"
#include "mozilla/TimeStamp.h"
#include "mozilla/Utf16.h"
#include "mozilla/a11y/AccAttributes.h"
#include "mozilla/a11y/CacheConstants.h"
#include "mozilla/a11y/DocManager.h"
#include "mozilla/a11y/States.h"
#include "mozilla/dom/Document.h"
#include "nsAccessibilityService.h"
#include "nsFocusManager.h"
#include "nsGkAtoms.h"
#include "nsIAccessibleEvent.h"
#include "nsIAccessibleTypes.h"
#include "nsIObserver.h"
#include "nsIObserverService.h"
#include "nsISelectionListener.h"
#include "nsTHashSet.h"

namespace zen {

using namespace mozilla::a11y;
using mozilla::LayoutDeviceIntRect;
using mozilla::MakeRefPtr;
using mozilla::TimeStamp;

static constexpr char kCaretPref[] = "accessibility.browsewithcaret";

// Which views to tell
// -------------------

namespace {

class Watcher final : public nsIObserver {
 public:
  NS_DECL_ISUPPORTS
  NS_DECL_NSIOBSERVER

  nsTArray<CefView*> mViews;  // weak: they remove themselves

  void Start() {
    if (nsCOMPtr<nsIObserverService> obs =
            mozilla::services::GetObserverService()) {
      obs->AddObserver(this, "a11y-init-or-shutdown", false);
    }
    mozilla::Preferences::AddStrongObserver(this, kCaretPref);
  }
  void Stop() {
    if (nsCOMPtr<nsIObserverService> obs =
            mozilla::services::GetObserverService()) {
      obs->RemoveObserver(this, "a11y-init-or-shutdown");
    }
    mozilla::Preferences::RemoveObserver(this, kCaretPref);
  }

 private:
  ~Watcher() = default;
};

NS_IMPL_ISUPPORTS(Watcher, nsIObserver)

RefPtr<Watcher>& TheWatcher() {
  static mozilla::StaticAutoPtr<RefPtr<Watcher>> sWatcher;
  if (!sWatcher) {
    sWatcher = new RefPtr<Watcher>();
  }
  return *sWatcher;
}

}  // namespace

NS_IMETHODIMP
Watcher::Observe(nsISupports*, const char* aTopic, const char16_t*) {
  const bool caret = !strcmp(aTopic, NS_PREFBRANCH_PREFCHANGE_TOPIC_ID);
  nsTArray<RefPtr<CefView>> views;
  for (CefView* view : mViews) {
    views.AppendElement(view);
  }
  for (const auto& view : views) {
    if (caret) {
      view->SendCaretBrowsing(CefAccessibility::CaretBrowsing());
    } else {
      view->UpdateAccessibility();
    }
  }
  return NS_OK;
}

void CefAccessibility::Watch(CefView* aView) {
  RefPtr<Watcher>& watcher = TheWatcher();
  if (!watcher) {
    watcher = new Watcher();
    watcher->Start();
  }
  watcher->mViews.AppendElement(aView);
}

void CefAccessibility::Unwatch(CefView* aView) {
  RefPtr<Watcher>& watcher = TheWatcher();
  if (watcher && watcher->mViews.RemoveElement(aView) &&
      watcher->mViews.IsEmpty()) {
    RefPtr<Watcher> last = watcher.forget();
    last->Stop();
  }
}

bool CefAccessibility::IsWanted() {
  return GetAccService() && !nsAccessibilityService::IsOnlyForPdfOutput();
}

bool CefAccessibility::CaretBrowsing() {
  return mozilla::Preferences::GetBool(kCaretPref);
}

// Fields
// ------

namespace {

void SetStr(AccAttributes* aFields, nsAtom* aKey, const nsCString& aValue) {
  if (!aValue.IsEmpty()) {
    aFields->SetAttributeStringCopy(aKey, NS_ConvertUTF8toUTF16(aValue));
  }
}

void SetAtom(AccAttributes* aFields, nsAtom* aKey, const nsCString& aValue) {
  if (!aValue.IsEmpty()) {
    aFields->SetAttribute(aKey, RefPtr<nsAtom>(NS_Atomize(aValue)));
  }
}

/** The text a client gets as the value, where Gecko can't work it out. */
const nsCString& TextValue(const AxNode& aNode) {
  const AxSource& src = *aNode.mSource;
  if (!src.Str(DHYANA_AX_ARIA_VALUE_TEXT).IsEmpty()) {
    return src.Str(DHYANA_AX_ARIA_VALUE_TEXT);
  }
  switch (aNode.mRole) {
    case roles::LINK:
      return src.Str(DHYANA_AX_URL);
    case roles::COMBOBOX:
    case roles::EDITCOMBOBOX:
    case roles::DATE_EDITOR:
    case roles::TIME_EDITOR:
      return src.Str(DHYANA_AX_VALUE);
    default:
      return EmptyCString();
  }
}

void AddTextBounds(AccAttributes* aFields, const AxNode& aNode,
                   int32_t aUnits) {
  const uint32_t length = aNode.TextLength();
  nsTArray<int32_t> chars(length * 4);
  nsTArray<int32_t> lines;
  auto units = [&](double aPx) {
    return int32_t(std::clamp(aPx * aUnits, -1e8, 1e8));
  };
  for (const AxTextBox& box : aNode.mBoxes) {
    const uint32_t start = chars.Length() / 4;
    const uint32_t count = std::min<uint32_t>(
        box.mSource->Name().Length(), length - start);
    if (box.mStartsLine && start < std::max(length, 1u)) {
      lines.AppendElement(int32_t(start));
    }
    const auto* ends = box.mSource->List(DHYANA_AX_CHARACTER_OFFSETS);
    const bool rtl = box.mSource->Int(DHYANA_AX_TEXT_DIRECTION) == 2;
    double from = 0;
    for (uint32_t i = 0; i < count; ++i) {
      const double to = ends && i < ends->Length() ? (*ends)[i] : from;
      chars.AppendElement(
          units(box.mX + (rtl ? box.mWidth - to : from)));
      chars.AppendElement(units(box.mY));
      chars.AppendElement(units(std::max(to - from, 0.0)));
      chars.AppendElement(units(box.mHeight));
      from = to;
    }
  }
  if (!chars.IsEmpty()) {
    while (chars.Length() < size_t(length) * 4) {
      chars.AppendElement(0);
    }
    aFields->SetAttribute(CacheKey::TextBounds, std::move(chars));
  }
  if (!lines.IsEmpty()) {
    aFields->SetAttribute(CacheKey::TextLineStarts, std::move(lines));
  }
}

/** Everything Gecko caches about an accessible. */
already_AddRefed<AccAttributes> FieldsFor(const AxDocument& aDoc,
                                          const AxNode& aNode) {
  auto fields = MakeRefPtr<AccAttributes>();
  const AxSource& src = *aNode.mSource;
  fields->SetAttribute(CacheKey::State, uint64_t(aNode.mStates));
  fields->SetAttribute(
      CacheKey::ParentRelativeBounds,
      nsRect(aNode.mRect[0], aNode.mRect[1], aNode.mRect[2], aNode.mRect[3]));

  if (!aNode.mId) {
    SetStr(fields, CacheKey::Name, aDoc.mTitle);
    SetStr(fields, CacheKey::MimeType, aDoc.mMimeType);
    fields->SetAttribute(CacheKey::AppUnitsPerDevPixel,
                         int32_t(aDoc.mAppUnitsPerPixel));
    fields->SetAttribute(CacheKey::Resolution, 1.0f);
    fields->SetAttribute(CacheKey::Viewport, aDoc.mOnScreen.Clone());
  } else if (aNode.IsText()) {
    if (aNode.mType != eHTMLBRType) {
      fields->SetAttributeStringCopy(CacheKey::Text, src.Name());
    }
    AddTextBounds(fields, aNode, aDoc.mAppUnitsPerPixel);
  } else if (aNode.mUseName) {
    SetStr(fields, CacheKey::Name, src.Str(DHYANA_AX_NAME));
  }
  if (!aNode.IsText() && aNode.mChildren.IsEmpty() && aNode.mId &&
      !src.Int(DHYANA_AX_PREVIOUS_ON_LINE_ID)) {
    fields->SetAttribute(CacheKey::TextLineStarts, nsTArray<int32_t>{0});
  }

  SetStr(fields, CacheKey::Description, src.Str(DHYANA_AX_DESCRIPTION));
  SetStr(fields, CacheKey::TextValue, TextValue(aNode));
  SetStr(fields, CacheKey::HTMLPlaceholder, src.Str(DHYANA_AX_PLACEHOLDER));
  SetStr(fields, CacheKey::Tooltip, src.Str(DHYANA_AX_TOOLTIP));
  SetStr(fields, CacheKey::AccessKey, src.Str(DHYANA_AX_ACCESS_KEY));
  if (aNode.mType == eImageType) {
    SetStr(fields, CacheKey::SrcURL, src.Str(DHYANA_AX_URL));
  }
  SetAtom(fields, CacheKey::TagName, src.Str(DHYANA_AX_HTML_TAG));
  SetAtom(fields, CacheKey::InputType, src.Str(DHYANA_AX_INPUT_TYPE));
  SetAtom(fields, CacheKey::CSSDisplay, src.Str(DHYANA_AX_DISPLAY));
  SetAtom(fields, CacheKey::Language, src.Str(DHYANA_AX_LANGUAGE));
  SetAtom(fields, CacheKey::DOMNodeID, src.Str(DHYANA_AX_HTML_ID));
  SetAtom(fields, CacheKey::DOMNodeClass, src.Str(DHYANA_AX_CLASS_NAME));
  if (aNode.mRoleMap == aria::NO_ROLE_MAP_ENTRY_INDEX) {
    SetStr(fields, CacheKey::ARIARole, src.Str(DHYANA_AX_ROLE));
  }

  // DHYANA_AX_VALUES_ACTION, without clickAncestor: Gecko finds that itself.
  static constexpr const char* kActions[] = {
      nullptr, "activate", "check", "click", nullptr,
      "jump",  "open",     "press", "select", "uncheck"};
  const int32_t action = src.Int(DHYANA_AX_DEFAULT_ACTION_VERB);
  if (action > 0 && size_t(action) < std::size(kActions) && kActions[action]) {
    SetAtom(fields, CacheKey::PrimaryAction, nsCString(kActions[action]));
  } else if (src.Int(DHYANA_AX_CLICKABLE)) {
    SetAtom(fields, CacheKey::PrimaryAction, "click"_ns);
  }

  if (aNode.mGenericTypes & eNumericValue) {
    const struct {
      nsAtom* mKey;
      uint8_t mFrom;
    } numbers[] = {
        {CacheKey::NumericValue, DHYANA_AX_VALUE_FOR_RANGE},
        {CacheKey::MinValue, DHYANA_AX_MIN_VALUE_FOR_RANGE},
        {CacheKey::MaxValue, DHYANA_AX_MAX_VALUE_FOR_RANGE},
        {CacheKey::Step, DHYANA_AX_STEP_VALUE_FOR_RANGE},
    };
    for (const auto& number : numbers) {
      if (const float* value = src.Float(number.mFrom)) {
        fields->SetAttribute(number.mKey, double(*value));
      }
    }
  }

  const int32_t level = src.Int(DHYANA_AX_HIERARCHICAL_LEVEL);
  if (level > 0) {
    fields->SetAttribute(aNode.mRole == roles::HEADING
                             ? static_cast<nsAtom*>(CacheKey::HeadingLevel)
                             : static_cast<nsAtom*>(nsGkAtoms::aria_level),
                         int32_t(level));
  }
  // Gecko works out positions by itself; the page's own word comes first.
  if (const int32_t size = src.Int(DHYANA_AX_SET_SIZE); size > 0) {
    fields->SetAttribute(nsGkAtoms::aria_setsize, int32_t(size));
  }
  if (const int32_t pos = src.Int(DHYANA_AX_POS_IN_SET); pos > 0) {
    fields->SetAttribute(nsGkAtoms::aria_posinset, int32_t(pos));
  }
  if (aNode.mGenericTypes & eTableCell) {
    // Bounded: Gecko builds a map of all the places a cell covers.
    const int32_t cols = src.Int(DHYANA_AX_TABLE_CELL_COLUMN_SPAN);
    const int32_t rows = src.Int(DHYANA_AX_TABLE_CELL_ROW_SPAN);
    if (cols > 1) {
      fields->SetAttribute(CacheKey::ColSpan, std::min(cols, 1000));
    }
    if (rows > 1) {
      fields->SetAttribute(CacheKey::RowSpan, std::min(rows, 1000));
    }
  }
  if (src.mRole == DHYANA_AX_ROLE_LAYOUT_TABLE) {
    fields->SetAttribute(CacheKey::TableLayoutGuess, true);
  }

  static constexpr struct {
    nsStaticAtom* mKey;
    uint8_t mFrom;
  } kRelations[] = {
      {nsGkAtoms::aria_labelledby, DHYANA_AX_LABELLEDBY_IDS},
      {nsGkAtoms::aria_describedby, DHYANA_AX_DESCRIBEDBY_IDS},
      {nsGkAtoms::aria_controls, DHYANA_AX_CONTROLS_IDS},
      {nsGkAtoms::aria_details, DHYANA_AX_DETAILS_IDS},
      {nsGkAtoms::aria_flowto, DHYANA_AX_FLOWTO_IDS},
      {nsGkAtoms::aria_errormessage, DHYANA_AX_ERROR_MESSAGE_IDS},
  };
  for (const auto& relation : kRelations) {
    nsTArray<uint64_t> ids;
    if (const auto* nodes = src.List(relation.mFrom)) {
      for (int32_t node : *nodes) {
        const uint64_t id = AxModel::MakeId(aNode.mTree, node);
        if (aDoc.Find(id) && !ids.Contains(id)) {
          ids.AppendElement(id);
        }
      }
    }
    if (!ids.IsEmpty()) {
      fields->SetAttribute(relation.mKey, std::move(ids));
    }
  }

  auto aria = MakeRefPtr<AccAttributes>();
  SetStr(aria, nsGkAtoms::aria_live, src.Str(DHYANA_AX_LIVE_STATUS));
  SetStr(aria, nsGkAtoms::aria_relevant, src.Str(DHYANA_AX_LIVE_RELEVANT));
  if (src.Int(DHYANA_AX_LIVE_ATOMIC)) {
    aria->SetAttribute(nsGkAtoms::aria_atomic,
                       RefPtr<nsAtom>(nsGkAtoms::_true));
  }
  if (src.Int(DHYANA_AX_BUSY)) {
    aria->SetAttribute(nsGkAtoms::aria_busy, RefPtr<nsAtom>(nsGkAtoms::_true));
  }
  static constexpr const char* kCurrent[] = {
      nullptr, nullptr, "true", "page", "step", "location", "date", "time"};
  const int32_t current = src.Int(DHYANA_AX_ARIA_CURRENT_STATE);
  if (current > 0 && size_t(current) < std::size(kCurrent) &&
      kCurrent[current]) {
    SetStr(aria, nsGkAtoms::aria_current, nsCString(kCurrent[current]));
  }
  SetStr(aria, nsGkAtoms::aria_roledescription,
         src.Str(DHYANA_AX_ROLE_DESCRIPTION));
  SetStr(aria, nsGkAtoms::aria_keyshortcuts,
         src.Str(DHYANA_AX_KEY_SHORTCUTS));
  if (aria->Count()) {
    fields->SetAttribute(CacheKey::ARIAAttributes, std::move(aria));
  }
  return fields.forget();
}

/** Whether FieldsFor may give something else for the two. */
bool LooksSame(const AxNode& aOld, const AxNode& aNew) {
  if (aOld.mSource != aNew.mSource || aOld.mStates != aNew.mStates ||
      aOld.mUseName != aNew.mUseName ||
      !std::equal(aOld.mRect, aOld.mRect + 4, aNew.mRect) ||
      aOld.mChildren.IsEmpty() != aNew.mChildren.IsEmpty() ||
      aOld.mBoxes.Length() != aNew.mBoxes.Length()) {
    return false;
  }
  for (size_t i = 0; i < aOld.mBoxes.Length(); ++i) {
    const AxTextBox& a = aOld.mBoxes[i];
    const AxTextBox& b = aNew.mBoxes[i];
    if (a.mSource != b.mSource || a.mX != b.mX || a.mY != b.mY ||
        a.mWidth != b.mWidth || a.mHeight != b.mHeight) {
      return false;
    }
  }
  return true;
}

/** Of aPositions, a longest increasing subsequence: true for its members. */
nsTArray<bool> Increasing(const nsTArray<uint32_t>& aPositions) {
  const size_t count = aPositions.Length();
  nsTArray<size_t> tails;  // by length - 1: where the best one ends
  nsTArray<size_t> before(count);
  before.SetLength(count);
  for (size_t i = 0; i < count; ++i) {
    size_t low = 0, high = tails.Length();
    while (low < high) {
      const size_t mid = (low + high) / 2;
      if (aPositions[tails[mid]] < aPositions[i]) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }
    before[i] = low ? tails[low - 1] : SIZE_MAX;
    if (low == tails.Length()) {
      tails.AppendElement(i);
    } else {
      tails[low] = i;
    }
  }
  nsTArray<bool> member;
  for (size_t i = 0; i < count; ++i) {
    member.AppendElement(false);
  }
  for (size_t i = tails.IsEmpty() ? SIZE_MAX : tails.LastElement();
       i != SIZE_MAX; i = before[i]) {
    member[i] = true;
  }
  return member;
}

/** Appends the show event for the subtree at aIndex. */
void AppendShow(const AxDocument& aDoc, uint32_t aIndex, bool aQuiet,
                nsTArray<MutationEventData>& aOut) {
  nsTArray<AccessibleData> tree;
  nsTArray<uint32_t> stack{aIndex};
  while (!stack.IsEmpty()) {
    const AxNode& node = aDoc.mNodes[stack.PopLastElement()];
    RefPtr<AccAttributes> fields = FieldsFor(aDoc, node);
    tree.AppendElement(AccessibleData(
        node.mId, node.mRole, aDoc.mNodes[node.mParent].mId,
        int32_t(node.mIndexInParent), node.mType,
        AccGenericType(node.mGenericTypes), node.mRoleMap,
        fields));
    // Backwards, so that siblings come off in order.
    for (size_t i = node.mChildren.Length(); i-- > 0;) {
      stack.AppendElement(node.mChildren[i]);
    }
  }
  aOut.AppendElement(ShowEventData(std::move(tree), aQuiet, true, false));
}

void AppendTextChange(uint64_t aID, const nsAString& aText, int32_t aStart,
                      bool aInserted, nsTArray<MutationEventData>& aOut) {
  if (!aText.IsEmpty()) {
    aOut.AppendElement(TextChangeEventData(aID, nsString(aText), aStart,
                                           aText.Length(), aInserted, true));
  }
}

}  // namespace

// Lifetime
// --------

void CefAccessibility::Shutdown() {
  if (mTimer) {
    mTimer->Cancel();
    mTimer = nullptr;
  }
  mView = nullptr;
  DestroyDocument();
  mStream.Clear();
}

CefAccessibility::DocAccessibleParent* CefAccessibility::Document() const {
  return mDoc && !mDoc->IsShutdown() ? mDoc.get() : nullptr;
}

bool CefAccessibility::IsShown() const { return mView && mView->IsActive(); }

void CefAccessibility::GetDocumentURL(nsACString& aURL) const {
  if (mCurrent) {
    aURL = mCurrent->mURL;
  }
}

void CefAccessibility::SetOwner(Element* aOwner) {
  if (mOwner == aOwner) {
    return;
  }
  // The element's accessible becomes, or stops being, an outer document.
  auto recreate = [](Element* aElement) {
    if (nsAccessibilityService* service = GetAccService()) {
      if (mozilla::PresShell* shell = aElement->OwnerDoc()->GetPresShell()) {
        service->RecreateAccessible(shell, aElement);
      }
    }
  };
  if (RefPtr<Element> old = mOwner.forget()) {
    Unregister(old);
    recreate(old);
  }
  if (RefPtr<Element> owner = aOwner) {
    mOwner = owner;
    Register(owner, this);
    recreate(owner);
  }
}

void CefAccessibility::PlaceholderChanged() {
  if (mDoc && mView) {
    SetOwner(mView->Placeholder());
    mFocusIsSent = false;
  }
  ScheduleUpdate();
}

void CefAccessibility::CreateDocument() {
  MOZ_ASSERT(!mDoc && mCurrent);
  mDoc = DocAccessibleParent::New();
  mDoc->SetTopLevel();
  mDoc->SetEngine(this);
  mFocusIsSent = false;
  mFocusRetries = 0;
  mAnchorSent = mCaretSent = AxPoint();
  SetOwner(mView->Placeholder());

  RefPtr<DocAccessibleParent> doc = mDoc;
  RefPtr<AxDocument> current = mCurrent;
  // Filled before clients can see it, so without events.
  nsTArray<MutationEventData> events;
  nsTArray<CacheData> cache;
  RefPtr<AccAttributes> fields = FieldsFor(*current, current->mNodes[0]);
  cache.AppendElement(CacheData(0, fields));
  events.AppendElement(
      CacheEventData(CacheUpdateType::Initial, std::move(cache)));
  for (uint32_t child : current->mNodes[0].mChildren) {
    AppendShow(*current, child, true, events);
  }
  (void)doc->RecvMutationEvents(std::move(events));
  DocManager::RemoteDocAdded(doc);
  if (current->mLoaded) {
    (void)doc->RecvEvent(0, nsIAccessibleEvent::EVENT_DOCUMENT_LOAD_COMPLETE);
  }
}

void CefAccessibility::DestroyDocument() {
  mCurrent = nullptr;
  if (RefPtr<DocAccessibleParent> doc = mDoc.forget()) {
    if (!doc->IsShutdown()) {
      doc->Destroy();
    }
    doc->SetEngine(nullptr);
  }
  SetOwner(nullptr);
}

// Updates
// -------

void CefAccessibility::HandleUpdate(cefhost::InMessage& aMsg) {
  if (!mView) {
    return;
  }
  if (aMsg.mIsFirst) {
    mStream.ClearAndRetainStorage();
  }
  bool ok = mStream.Length() + aMsg.mBytes.Length() <= DHYANA_AX_MAX_STREAM;
  if (ok) {
    mStream.AppendElements(aMsg.mBytes);
    if (!aMsg.mIsLast) {
      return;
    }
    ok = mModel.Apply(mStream);
    mStream.Clear();
  }
  if (!ok) {
    mView->AccessibilityFailed();  // shuts this down
    return;
  }
  ScheduleUpdate();
}

void CefAccessibility::ScheduleUpdate() {
  if (!mView || mArmed) {
    return;
  }
  // At most about a tenth of the main thread's time; background tabs wait.
  Arm(mView->IsActive() ? uint32_t(std::min(mCostMs * 10, 1000.0)) : 1000);
}

void CefAccessibility::Arm(uint32_t aDelayMs) {
  if (!mTimer) {
    mTimer = NS_NewTimer();
  }
  if (mTimer) {
    mArmed = true;
    mTimer->InitWithNamedFuncCallback(
        [](nsITimer*, void* aClosure) {
          RefPtr<CefAccessibility> self =
              static_cast<CefAccessibility*>(aClosure);
          self->mArmed = false;
          self->Update();
        },
        this, aDelayMs, nsITimer::TYPE_ONE_SHOT, "CefAccessibility"_ns);
  }
}

void CefAccessibility::Update() {
  if (!mView || !IsWanted()) {
    return;
  }
  if (mDoc && mDoc->IsShutdown()) {
    DestroyDocument();  // the service ended and started again
  }
  const TimeStamp start = TimeStamp::Now();
  const double dpr = mView->Dpr();
  RefPtr<AxDocument> next =
      mModel.Derive(mView->Width() * dpr, mView->Height() * dpr, dpr);
  nsTArray<AxEvent> events = mModel.TakeEvents();
  if (!next || !mView->Placeholder()) {
    return;
  }
  if (!mDoc || !mCurrent || mCurrent->mIdentity != next->mIdentity) {
    DestroyDocument();
    mCurrent = next;
    CreateDocument();
  } else {
    RefPtr<AxDocument> old = std::move(mCurrent);
    mCurrent = next;
    ApplyChanges(*old);
  }
  // Clients ran in between and may have closed the view.
  if (mView) {
    FireFocus(false);
  }
  if (mView) {
    FireCaret(false);
  }
  if (mView) {
    FireHostEvents(events);
  }
  mCostMs = (TimeStamp::Now() - start).ToMilliseconds();
}

void CefAccessibility::ApplyChanges(const AxDocument& aOld) {
  RefPtr<DocAccessibleParent> doc = mDoc;
  RefPtr<AxDocument> current = mCurrent;
  const AxDocument& now = *current;

  // An accessible stays if its parent does, it is still the same kind of
  // thing, and it kept its place among those that stay. Anything else goes
  // and comes back with all below it.
  struct Pair {
    uint32_t mOld, mNew;
  };
  nsTArray<Pair> kept{{0, 0}};
  nsTArray<MutationEventData> hides, caches, shows;
  nsTArray<uint64_t> reordered;
  nsTArray<CacheData> cache;
  for (size_t at = 0; at < kept.Length(); ++at) {
    const AxNode& a = aOld.mNodes[kept[at].mOld];
    const AxNode& b = now.mNodes[kept[at].mNew];

    nsTArray<uint32_t> places;  // among a's children
    nsTArray<Pair> candidates;
    for (uint32_t child : b.mChildren) {
      const AxNode& node = now.mNodes[child];
      auto old = aOld.mIndexes.MaybeGet(node.mId);
      if (old && aOld.mNodes[*old].mParent == kept[at].mOld &&
          aOld.mNodes[*old].SameKind(node)) {
        places.AppendElement(aOld.mNodes[*old].mIndexInParent);
        candidates.AppendElement(Pair{*old, child});
      }
    }
    const nsTArray<bool> stays = Increasing(places);
    nsTHashSet<uint32_t> staying, stayingNew;
    for (size_t i = 0; i < candidates.Length(); ++i) {
      if (stays[i]) {
        staying.Insert(candidates[i].mOld);
        stayingNew.Insert(candidates[i].mNew);
        kept.AppendElement(candidates[i]);
      }
    }
    const bool changed = staying.Count() != a.mChildren.Length() ||
                         staying.Count() != b.mChildren.Length();
    if (changed) {
      reordered.AppendElement(b.mId);
      // From the end, so that offsets still count what is before.
      int32_t offset = aOld.TextOffset(a, UINT32_MAX);
      for (size_t i = a.mChildren.Length(); i-- > 0;) {
        const AxNode& child = aOld.mNodes[a.mChildren[i]];
        offset -= int32_t(child.TextLength());
        if (staying.Contains(a.mChildren[i])) {
          continue;
        }
        hides.AppendElement(HideEventData(child.mId, true));
        if (a.IsHyperText()) {
          AppendTextChange(a.mId, child.Text(), offset, false, hides);
        }
      }
      offset = 0;
      for (uint32_t index : b.mChildren) {
        const AxNode& child = now.mNodes[index];
        if (!stayingNew.Contains(index)) {
          AppendShow(now, index, false, shows);
          if (b.IsHyperText()) {
            AppendTextChange(b.mId, child.Text(), offset, true, shows);
          }
        }
        offset += int32_t(child.TextLength());
      }
    }

    const bool docChanged =
        !b.mId && (aOld.mOnScreen != now.mOnScreen ||
                   aOld.mTitle != now.mTitle ||
                   aOld.mAppUnitsPerPixel != now.mAppUnitsPerPixel);
    if (docChanged || !LooksSame(a, b)) {
      RefPtr<AccAttributes> was = FieldsFor(aOld, a);
      RefPtr<AccAttributes> fields = FieldsFor(now, b);
      for (auto entry : *was) {
        if (!fields->HasAttribute(entry.Name())) {
          fields->SetAttribute(entry.Name(), DeleteEntry());
        }
      }
      cache.AppendElement(CacheData(b.mId, fields));
    }
  }
  if (!cache.IsEmpty()) {
    caches.AppendElement(
        CacheEventData(CacheUpdateType::Update, std::move(cache)));
  }

  // Text that changed inside text nodes that stay.
  for (const Pair& pair : kept) {
    const AxNode& a = aOld.mNodes[pair.mOld];
    const AxNode& b = now.mNodes[pair.mNew];
    if (!b.IsText() || a.mSource == b.mSource ||
        a.mSource->Name() == b.mSource->Name()) {
      continue;
    }
    const AxNode& parent = now.mNodes[b.mParent];
    if (!parent.IsHyperText()) {
      continue;
    }
    const nsString& from = a.mSource->Name();
    const nsString& to = b.mSource->Name();
    const uint32_t shorter = std::min(from.Length(), to.Length());
    uint32_t head = 0, tail = 0;
    while (head < shorter && from[head] == to[head]) {
      ++head;
    }
    if (head && mozilla::IsHighSurrogate(from[head - 1])) {
      --head;
    }
    while (tail < shorter - head &&
           from[from.Length() - 1 - tail] == to[to.Length() - 1 - tail]) {
      ++tail;
    }
    if (tail && mozilla::IsLowSurrogate(from[from.Length() - tail])) {
      --tail;
    }
    const int32_t offset =
        now.TextOffset(parent, b.mIndexInParent) + int32_t(head);
    AppendTextChange(parent.mId,
                     Substring(from, head, from.Length() - head - tail),
                     offset, false, shows);
    AppendTextChange(parent.mId, Substring(to, head, to.Length() - head - tail),
                     offset, true, shows);
  }
  for (uint64_t id : reordered) {
    shows.AppendElement(
        ReorderEventData(id, nsIAccessibleEvent::EVENT_REORDER));
  }
  hides.AppendElements(std::move(caches));
  hides.AppendElements(std::move(shows));
  if (!hides.IsEmpty()) {
    (void)doc->RecvMutationEvents(std::move(hides));
  }

  // The rest needs the tree complete.
  if (!aOld.mLoaded && now.mLoaded) {
    (void)doc->RecvEvent(0, nsIAccessibleEvent::EVENT_DOCUMENT_LOAD_COMPLETE);
  }
  if (aOld.mTitle != now.mTitle) {
    (void)doc->RecvEvent(0, nsIAccessibleEvent::EVENT_NAME_CHANGE);
  }
  for (const Pair& pair : kept) {
    const AxNode& a = aOld.mNodes[pair.mOld];
    const AxNode& b = now.mNodes[pair.mNew];
    const uint64_t states =
        (a.mStates ^ b.mStates) & ~kRemoteCalculatedStates;
    for (uint64_t left = states; left; left &= left - 1) {
      const uint64_t state = left & ~(left - 1);
      (void)doc->RecvStateChangeEvent(b.mId, state, !!(b.mStates & state));
    }
    if (a.mSource == b.mSource || !b.mId) {
      continue;
    }
    if (states & states::SELECTED) {
      const bool selected = b.mStates & states::SELECTED;
      const AxNode* widget = &b;
      while (widget->mId && !(widget->mGenericTypes & eSelect)) {
        widget = &now.mNodes[widget->mParent];
      }
      if (widget->mId) {
        const bool multiple = widget->mStates & states::MULTISELECTABLE;
        if (multiple || selected) {
          (void)doc->RecvSelectionEvent(
              b.mId, widget->mId,
              !selected  ? nsIAccessibleEvent::EVENT_SELECTION_REMOVE
              : multiple ? nsIAccessibleEvent::EVENT_SELECTION_ADD
                         : nsIAccessibleEvent::EVENT_SELECTION);
        }
      }
    }
    const AxSource& x = *a.mSource;
    const AxSource& y = *b.mSource;
    if ((a.mUseName || b.mUseName) &&
        x.Str(DHYANA_AX_NAME) != y.Str(DHYANA_AX_NAME)) {
      (void)doc->RecvEvent(b.mId, nsIAccessibleEvent::EVENT_NAME_CHANGE);
    }
    if (x.Str(DHYANA_AX_DESCRIPTION) != y.Str(DHYANA_AX_DESCRIPTION)) {
      (void)doc->RecvEvent(b.mId, nsIAccessibleEvent::EVENT_DESCRIPTION_CHANGE);
    }
    const float* before = x.Float(DHYANA_AX_VALUE_FOR_RANGE);
    const float* after = y.Float(DHYANA_AX_VALUE_FOR_RANGE);
    if ((b.mGenericTypes & eNumericValue) &&
        (!before != !after || (before && *before != *after))) {
      (void)doc->RecvEvent(b.mId, nsIAccessibleEvent::EVENT_VALUE_CHANGE);
    }
    if (TextValue(a) != TextValue(b) ||
        (b.IsTextControl() &&
         x.Str(DHYANA_AX_VALUE) != y.Str(DHYANA_AX_VALUE))) {
      (void)doc->RecvEvent(b.mId, nsIAccessibleEvent::EVENT_TEXT_VALUE_CHANGE);
    }
  }
}

void CefAccessibility::FireHostEvents(const nsTArray<AxEvent>& aEvents) {
  RefPtr<DocAccessibleParent> doc = mDoc;
  RefPtr<AxDocument> current = mCurrent;
  for (const AxEvent& event : aEvents) {
    if (!current->Find(event.mId)) {
      continue;
    }
    if (event.mType == DHYANA_AX_EVENT_ALERT) {
      (void)doc->RecvEvent(event.mId, nsIAccessibleEvent::EVENT_ALERT);
    } else if (event.mType == DHYANA_AX_EVENT_SCROLLED_TO_ANCHOR) {
      (void)doc->RecvEvent(event.mId, nsIAccessibleEvent::EVENT_SCROLLING_START);
    }
  }
}

// Focus and caret
// ---------------

bool CefAccessibility::HasFocus() const {
  return mView && mView->IsActive() && Document() && mCurrent &&
         GetFocused() == this;
}

void CefAccessibility::FireFocus(bool aForce) {
  if (!HasFocus()) {
    mFocusIsSent = false;
    return;
  }
  if (!aForce && mFocusIsSent && mFocusSent == mCurrent->mFocus) {
    return;
  }
  if (!mDoc->OuterDocOfRemoteBrowser()) {
    // Gecko makes the element's accessible on its next refresh. An event
    // from a document with no parent would get lost.
    if (mFocusRetries < 40 && !mArmed) {
      ++mFocusRetries;
      Arm(50);
    }
    return;
  }
  mFocusRetries = 0;
  mFocusSent = mCurrent->mFocus;
  mFocusIsSent = true;
  RefPtr<DocAccessibleParent> doc = mDoc;
  const AxRect caret = mCurrent->CaretRect();
  (void)doc->RecvFocusEvent(
      mFocusSent, LayoutDeviceIntRect(int32_t(caret.mX), int32_t(caret.mY),
                                      int32_t(caret.mWidth),
                                      int32_t(caret.mHeight)));
  if (mView) {
    FireCaret(true);
  }
}

void CefAccessibility::FireCaret(bool aForce) {
  RefPtr<DocAccessibleParent> doc = Document();
  RefPtr<AxDocument> current = mCurrent;
  if (!doc || !current || current->mCaret.mOffset < 0) {
    return;
  }
  const AxPoint anchor =
      current->mAnchor.mOffset < 0 ? current->mCaret : current->mAnchor;
  const AxPoint caret = current->mCaret;
  if (!aForce && anchor == mAnchorSent && caret == mCaretSent) {
    return;
  }
  mAnchorSent = anchor;
  mCaretSent = caret;
  const bool focused = HasFocus();
  const bool collapsed = anchor == caret;
  const AxRect rect = current->CaretRect();
  // Without the focus this only keeps what clients may ask for current.
  (void)doc->RecvCaretMoveEvent(
      caret.mId,
      LayoutDeviceIntRect(int32_t(rect.mX), int32_t(rect.mY),
                          int32_t(rect.mWidth), int32_t(rect.mHeight)),
      caret.mOffset, collapsed, false, nsISelectionListener::NO_AMOUNT, true,
      !focused);
  if (collapsed || !focused) {
    return;
  }
  // Ranges go forward in the page.
  auto place = [&](const AxPoint& aPoint) {
    const uint32_t index = aPoint.mId ? *current->mIndexes.MaybeGet(aPoint.mId)
                                      : 0;
    const AxNode& node = current->mNodes[index];
    int32_t offset = 0;
    for (uint32_t child : node.mChildren) {
      const int32_t next = offset + int32_t(current->mNodes[child].TextLength());
      if (aPoint.mOffset < next) {
        return std::pair(child, aPoint.mOffset - offset);
      }
      offset = next;
    }
    // At the end: after everything inside.
    uint32_t last = index;
    while (!current->mNodes[last].mChildren.IsEmpty()) {
      last = current->mNodes[last].mChildren.LastElement();
    }
    return std::pair(last, INT32_MAX);
  };
  const bool forward = place(anchor) <= place(caret);
  const AxPoint& start = forward ? anchor : caret;
  const AxPoint& end = forward ? caret : anchor;
  nsTArray<TextRangeData> ranges;
  ranges.AppendElement(
      TextRangeData(start.mId, end.mId, start.mOffset, end.mOffset));
  (void)doc->RecvTextSelectionChangeEvent(caret.mId, std::move(ranges));
}

void CefAccessibility::RestoreFocus() {
  RefPtr<CefAccessibility> kungFuDeathGrip = this;
  FireFocus(true);
}

// Actions
// -------

bool CefAccessibility::Target(uint64_t aID, uint32_t& aTree,
                              int32_t& aNode) const {
  if (!mView || !mCurrent) {
    return false;
  }
  const AxNode* node = aID ? mCurrent->Find(aID) : &mCurrent->mNodes[0];
  // Generated content has no DOM node (its ids are negative): what it is in.
  while (node && node->mSource->mId <= 0 && node->mId) {
    node = &mCurrent->mNodes[node->mParent];
  }
  if (!node || node->mSource->mId <= 0) {
    return false;
  }
  aTree = node->mTree;
  aNode = node->mSource->mId;
  return true;
}

void CefAccessibility::SendAction(uint32_t aAction, uint64_t aID,
                                  int32_t aStart, const nsAString& aText) {
  uint32_t tree;
  int32_t node;
  if (Target(aID, tree, node)) {
    mView->Send(cefhost::A11yAction(mView->Id(), aAction, tree, node, aStart, 0,
                                    0, aText));
  }
}

void CefAccessibility::TakeFocus(uint64_t aID) {
  RefPtr<CefAccessibility> kungFuDeathGrip = this;
  if (RefPtr<Element> owner = mOwner; owner && GetFocused() != this) {
    if (RefPtr<nsFocusManager> fm = nsFocusManager::GetFocusManager()) {
      fm->SetFocus(owner, nsIFocusManager::FLAG_NOSCROLL);
    }
  }
  if (aID) {
    SendAction(DHYANA_A11Y_FOCUS, aID);
  }
}

void CefAccessibility::DoAction(uint64_t aID) {
  SendAction(DHYANA_A11Y_DEFAULT_ACTION, aID);
}

void CefAccessibility::ScrollTo(uint64_t aID, uint32_t aScrollType) {
  int32_t where = 0;  // the nearest edge
  switch (aScrollType) {
    case nsIAccessibleScrollType::SCROLL_TYPE_TOP_LEFT:
    case nsIAccessibleScrollType::SCROLL_TYPE_TOP_EDGE:
      where = 1;
      break;
    case nsIAccessibleScrollType::SCROLL_TYPE_BOTTOM_RIGHT:
    case nsIAccessibleScrollType::SCROLL_TYPE_BOTTOM_EDGE:
      where = 2;
      break;
    default:
      break;
  }
  SendAction(DHYANA_A11Y_SCROLL_INTO_VIEW, aID, where);
}

void CefAccessibility::SetNumericValue(uint64_t aID, double aValue) {
  nsAutoString text;
  text.AppendFloat(aValue);
  SendAction(DHYANA_A11Y_SET_VALUE, aID, 0, text);
}

void CefAccessibility::ReplaceText(uint64_t aID, const nsAString& aText) {
  // A message holds 64 KiB; a longer text would arrive empty.
  if (aText.Length() <= 20000) {
    SendAction(DHYANA_A11Y_SET_VALUE, aID, 0, aText);
  }
}

void CefAccessibility::SetTextSelection(uint64_t aStartID, int32_t aStartOffset,
                                        uint64_t aEndID, int32_t aEndOffset) {
  if (!mView || !mCurrent) {
    return;
  }
  struct End {
    const AxNode* mNode;
    int32_t mOffset;
  };
  const AxDocument& doc = *mCurrent;
  auto resolve = [&](uint64_t aID, int32_t aOffset) -> End {
    const AxNode* node = aID ? doc.Find(aID) : &doc.mNodes[0];
    if (!node) {
      return {nullptr, 0};
    }
    // Down to a text node.
    while (!node->IsText() && !node->IsTextControl() &&
           !node->mChildren.IsEmpty()) {
      const bool inside =
          aOffset >= 0 && size_t(aOffset) < node->mChildren.Length();
      node = &doc.mNodes[inside ? node->mChildren[aOffset]
                                : node->mChildren.LastElement()];
      aOffset = inside ? 0
                       : int32_t(node->IsText() ? node->TextLength()
                                                : node->mChildren.Length());
    }
    if (node->IsText() && doc.mNodes[node->mParent].IsTextControl()) {
      const AxNode& field = doc.mNodes[node->mParent];
      return {&field, doc.TextOffset(field, node->mIndexInParent) + aOffset};
    }
    return {node, aOffset};
  };
  const End start = resolve(aStartID, aStartOffset);
  const End end = resolve(aEndID, aEndOffset);
  if (!start.mNode || !end.mNode || start.mNode->mTree != end.mNode->mTree ||
      start.mNode->mSource->mId <= 0 || end.mNode->mSource->mId <= 0 ||
      (start.mNode->IsTextControl() || end.mNode->IsTextControl()
           ? start.mNode != end.mNode
           : !start.mNode->IsText() || !end.mNode->IsText())) {
    return;
  }
  // The texts let the host find the place in the DOM's own text, which has
  // the white space that isn't shown.
  auto text = [](const AxNode* aNode) {
    return aNode->IsText() && aNode->TextLength() <= 8000 ? aNode->Text()
                                                          : nsString();
  };
  mView->Send(cefhost::A11yAction(
      mView->Id(), DHYANA_A11Y_SET_SELECTION, start.mNode->mTree,
      start.mNode->mSource->mId, start.mOffset, end.mNode->mSource->mId,
      end.mOffset, text(start.mNode), text(end.mNode)));
}

}  // namespace zen
