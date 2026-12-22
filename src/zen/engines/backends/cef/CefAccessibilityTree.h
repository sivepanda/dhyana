/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#ifndef mozilla_zen_CefAccessibilityTree_h
#define mozilla_zen_CefAccessibilityTree_h

#include "DhanyaHostAccessibility.h"
#include "mozilla/a11y/AccTypes.h"
#include "mozilla/a11y/Role.h"
#include "mozilla/RefPtr.h"
#include "mozilla/Span.h"
#include "mozilla/UniquePtr.h"
#include "nsISupportsImpl.h"
#include "nsString.h"
#include "nsTArray.h"
#include "nsTHashMap.h"

/**
 * Chromium's accessibility trees of one page, and the Gecko tree made from
 * them. No accessibles and no events here: CefAccessibility compares two
 * AxDocuments and tells Gecko.
 *
 * The input comes from another process and may be wrong or hostile. AxModel
 * takes any well-formed stream, whatever it says; Derive() visits each node
 * once and gives it an id of our own, so an AxDocument is always a proper
 * tree with unique ids.
 */
namespace zen {

/** A node as the host sent it. Never changed: an update replaces it. */
struct AxSource {
  NS_INLINE_DECL_REFCOUNTING(AxSource)

  int32_t mId = 0;
  uint8_t mRole = 0;     // DHANYA_AX_ROLE_*
  uint32_t mStates = 0;  // 1 << DHANYA_AX_STATE_*
  nsTArray<int32_t> mChildren;

  template <typename T>
  struct Attr {
    uint8_t mKey;
    T mValue;
  };
  nsTArray<Attr<int32_t>> mInts;
  nsTArray<Attr<nsCString>> mStrings;
  nsTArray<Attr<float>> mFloats;
  nsTArray<Attr<nsTArray<int32_t>>> mLists;

  bool Is(int aState) const { return mStates & (1u << aState); }
  /** 0 when absent. */
  int32_t Int(uint8_t aKey) const;
  /** Empty when absent. */
  const nsCString& Str(uint8_t aKey) const;
  const float* Float(uint8_t aKey) const;
  const nsTArray<int32_t>* List(uint8_t aKey) const;
  /** The name in UTF-16: the text of text nodes. */
  const nsString& Name() const;

 private:
  ~AxSource() = default;
  mutable nsString mName16;
  mutable bool mHasName16 = false;
};

struct AxBounds {
  int32_t mContainer = 0;
  float mX = 0, mY = 0, mWidth = 0, mHeight = 0;
  bool mHasTransform = false;
  float mTransform[6] = {1, 0, 0, 1, 0, 0};
};

/** Device px, relative to the page's top left corner. */
struct AxRect {
  double mX = 0, mY = 0, mWidth = 0, mHeight = 0;
};

/** One line of a text node. */
struct AxTextBox {
  RefPtr<AxSource> mSource;
  float mX, mY, mWidth, mHeight;  // relative to the text node, device px
  bool mStartsLine;
};

/** One accessible of the Gecko tree. */
struct AxNode {
  uint64_t mId = 0;  // 0: the document
  RefPtr<AxSource> mSource;
  uint32_t mTree = 0;
  uint32_t mParent = 0;         // index into AxDocument::mNodes
  uint32_t mIndexInParent = 0;  // among mParent's mChildren
  nsTArray<uint32_t> mChildren;
  mozilla::a11y::role mRole = mozilla::a11y::roles::NOTHING;
  mozilla::a11y::AccType mType = mozilla::a11y::eNoType;
  uint32_t mGenericTypes = 0;
  uint8_t mRoleMap = 0;
  uint64_t mStates = 0;
  /** Relative to the parent, app units. */
  int32_t mRect[4] = {0, 0, 0, 0};
  AxRect mAbsolute;
  nsTArray<AxTextBox> mBoxes;
  /** The page's name for it, when Gecko can't compute it from the text. */
  bool mUseName = false;

  bool IsText() const { return mGenericTypes & mozilla::a11y::eText; }
  bool IsHyperText() const {
    return mGenericTypes & mozilla::a11y::eHyperText;
  }
  /** <input> or <textarea>: all its text is below it, in its own offsets. */
  bool IsTextControl() const {
    return mType == mozilla::a11y::eHTMLTextFieldType ||
           mType == mozilla::a11y::eHTMLTextPasswordFieldType;
  }
  /** Its text in the parent's hypertext. */
  nsString Text() const;
  uint32_t TextLength() const;
  /** Whether an accessible made for aOther can go on as this one. */
  bool SameKind(const AxNode& aOther) const {
    return mRole == aOther.mRole && mType == aOther.mType &&
           mGenericTypes == aOther.mGenericTypes && mRoleMap == aOther.mRoleMap;
  }
};

/** A place in the text: an accessible and an offset in its hypertext. */
struct AxPoint {
  uint64_t mId = 0;
  int32_t mOffset = -1;  // -1: nowhere
  bool operator==(const AxPoint& aOther) const {
    return mId == aOther.mId && mOffset == aOther.mOffset;
  }
};

struct AxDocument {
  NS_INLINE_DECL_REFCOUNTING(AxDocument)

  nsTArray<AxNode> mNodes;  // preorder; [0] is the document
  nsTHashMap<uint64_t, uint32_t> mIndexes;
  /** Which page this is: changes with each navigation. */
  uint64_t mIdentity = 0;
  nsCString mURL, mTitle, mMimeType;
  bool mLoaded = false;
  uint64_t mFocus = 0;
  AxPoint mAnchor, mCaret;
  /** Accessibles on screen, topmost first. */
  nsTArray<uint64_t> mOnScreen;
  int32_t mAppUnitsPerPixel = 60;

  const AxNode* Find(uint64_t aId) const {
    auto index = mIndexes.MaybeGet(aId);
    return index ? &mNodes[*index] : nullptr;
  }
  /** Where aNode's child aChild (mChildren.Length(): the end) starts. */
  int32_t TextOffset(const AxNode& aNode, uint32_t aChild) const;
  /** The caret's box, device px relative to the page. */
  AxRect CaretRect() const;

 private:
  ~AxDocument() = default;
};

struct AxEvent {
  uint8_t mType;  // DHANYA_AX_EVENT_*
  uint64_t mId;   // may be of a node that has no accessible
};

class AxModel {
 public:
  /**
   * Applies a complete stream (DhanyaHostAccessibility.h). False if it is
   * malformed or over a limit; the model must then be thrown away.
   */
  bool Apply(mozilla::Span<const uint8_t> aStream);

  /** Null while there is no page. aWidth/aHeight: the view, device px. */
  already_AddRefed<AxDocument> Derive(double aWidth, double aHeight,
                                      double aDpr);

  /** Events since the last call. */
  nsTArray<AxEvent> TakeEvents() { return std::move(mEvents); }

  static uint64_t MakeId(uint32_t aTree, int32_t aNode) {
    return (uint64_t(aTree) << 32) | uint32_t(aNode);
  }
  static uint32_t TreeOf(uint64_t aId) { return uint32_t(aId >> 32); }
  static int32_t NodeOf(uint64_t aId) { return int32_t(uint32_t(aId)); }

 private:
  struct Entry {
    RefPtr<AxSource> mSource;
    AxBounds mBounds;
    int32_t mScrollX = 0, mScrollY = 0;
  };
  struct Tree {
    uint32_t mParent = 0;
    uint32_t mFocusedTree = 0;
    bool mLoaded = false;
    int32_t mFocusId = 0;
    int32_t mAnchorId = 0, mAnchorOffset = 0;
    int32_t mCaretId = 0, mCaretOffset = 0;
    nsCString mURL, mTitle, mMimeType;
    int32_t mRoot = 0;
    nsTHashMap<uint32_t, Entry> mNodes;  // by uint32_t(node id)
  };
  class Builder;

  Tree* GetTree(uint32_t aNumber);
  void DropOtherPages();

  nsTHashMap<uint32_t, mozilla::UniquePtr<Tree>> mTrees;
  uint32_t mTop = 0;  // the page's own tree
  bool mHasScroll = false;  // newer than the root node's scroll attributes
  float mScrollX = 0, mScrollY = 0;
  nsTArray<AxEvent> mEvents;
};

}  // namespace zen

#endif  // mozilla_zen_CefAccessibilityTree_h
