/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "CefAccessibilityTree.h"

#include <algorithm>
#include <cmath>
#include <memory>

#include "ARIAMap.h"
#include "DhanyaHostIpc.h"
#include "mozilla/a11y/States.h"
#include "nsTHashSet.h"

namespace zen {

using namespace mozilla::a11y;
using mozilla::Span;
using mozilla::UniquePtr;

// AxSource
// --------

int32_t AxSource::Int(uint8_t aKey) const {
  for (const auto& attr : mInts) {
    if (attr.mKey == aKey) {
      return attr.mValue;
    }
  }
  return 0;
}

const nsCString& AxSource::Str(uint8_t aKey) const {
  for (const auto& attr : mStrings) {
    if (attr.mKey == aKey) {
      return attr.mValue;
    }
  }
  return EmptyCString();
}

const float* AxSource::Float(uint8_t aKey) const {
  for (const auto& attr : mFloats) {
    if (attr.mKey == aKey) {
      return &attr.mValue;
    }
  }
  return nullptr;
}

const nsTArray<int32_t>* AxSource::List(uint8_t aKey) const {
  for (const auto& attr : mLists) {
    if (attr.mKey == aKey) {
      return &attr.mValue;
    }
  }
  return nullptr;
}

const nsString& AxSource::Name() const {
  if (!mHasName16) {
    CopyUTF8toUTF16(Str(DHANYA_AX_NAME), mName16);
    mHasName16 = true;
  }
  return mName16;
}

// AxNode, AxDocument
// ------------------

nsString AxNode::Text() const {
  if (mType == eHTMLBRType) {
    return u"\n"_ns;
  }
  if (IsText()) {
    return mSource->Name();
  }
  return nsString(u"\xFFFC"_ns);
}

uint32_t AxNode::TextLength() const {
  return mType == eHTMLBRType || !IsText() ? 1 : mSource->Name().Length();
}

int32_t AxDocument::TextOffset(const AxNode& aNode, uint32_t aChild) const {
  uint32_t offset = 0;
  const uint32_t end = std::min<uint32_t>(aChild, aNode.mChildren.Length());
  for (uint32_t i = 0; i < end; ++i) {
    offset += mNodes[aNode.mChildren[i]].TextLength();
  }
  return int32_t(std::min<uint32_t>(offset, INT32_MAX));
}

AxRect AxDocument::CaretRect() const {
  const AxNode* node = mCaret.mOffset >= 0 ? Find(mCaret.mId) : nullptr;
  if (!node) {
    return {};
  }
  AxRect rect = node->mAbsolute;
  rect.mWidth = 1;
  int64_t left = mCaret.mOffset;
  for (uint32_t child : node->mChildren) {
    const AxNode& leaf = mNodes[child];
    const uint32_t length = leaf.TextLength();
    if (left > length) {
      left -= length;
      continue;
    }
    for (const AxTextBox& box : leaf.mBoxes) {
      const uint32_t chars = box.mSource->Name().Length();
      rect.mX = leaf.mAbsolute.mX + box.mX;
      rect.mY = leaf.mAbsolute.mY + box.mY;
      rect.mHeight = box.mHeight;
      if (left <= chars) {
        const auto* ends = box.mSource->List(DHANYA_AX_CHARACTER_OFFSETS);
        if (left > 0 && ends && size_t(left) <= ends->Length()) {
          rect.mX += (*ends)[left - 1];
        }
        break;
      }
      left -= chars;
    }
    break;
  }
  return rect;
}

// AxModel: the stream
// -------------------

namespace {

class Stream {
 public:
  explicit Stream(Span<const uint8_t> aData) {
    mR.p = aData.Elements();
    mR.len = uint32_t(aData.Length());
    mR.pos = 0;
    mR.error = 0;
  }
  template <typename T>
  T Get() {
    T value;
    dhanya_read_bytes(&mR, &value, sizeof value);
    return value;
  }
  void Str(nsCString& aOut) {
    const char* s;
    uint32_t n;
    dhanya_read_str(&mR, &s, &n);
    if (n > DHANYA_AX_MAX_STRING) {
      mR.error = 1;
      return;
    }
    aOut.Assign(s, n);
  }
  void Ints(nsTArray<int32_t>& aOut) {
    const uint32_t count = Get<uint32_t>();
    if (mR.error || count > Left() / sizeof(int32_t)) {
      mR.error = 1;
      return;
    }
    aOut.SetLength(count);
    dhanya_read_bytes(&mR, aOut.Elements(), count * sizeof(int32_t));
  }
  float Float() {
    const float value = Get<float>();
    return std::isfinite(value) ? value : 0;
  }
  void Bounds(AxBounds& aOut) {
    aOut.mContainer = Get<int32_t>();
    aOut.mX = Float();
    aOut.mY = Float();
    aOut.mWidth = Float();
    aOut.mHeight = Float();
    aOut.mHasTransform = Get<uint8_t>() != 0;
    if (aOut.mHasTransform) {
      for (float& f : aOut.mTransform) {
        f = Float();
      }
    }
  }
  uint32_t Left() const { return mR.len - mR.pos; }
  bool Failed() const { return mR.error; }

 private:
  DhanyaReader mR{};
};

already_AddRefed<AxSource> ReadNode(Stream& aStream, AxBounds& aBounds) {
  auto node = mozilla::MakeRefPtr<AxSource>();
  node->mId = aStream.Get<int32_t>();
  node->mRole = aStream.Get<uint8_t>();
  if (node->mRole >= DHANYA_AX_ROLE_COUNT) {
    node->mRole = DHANYA_AX_ROLE_NONE;
  }
  node->mStates = aStream.Get<uint32_t>();
  aStream.Bounds(aBounds);
  aStream.Ints(node->mChildren);
  const uint8_t attrs = aStream.Get<uint8_t>();
  for (uint8_t i = 0; i < attrs && !aStream.Failed(); ++i) {
    const uint8_t key = aStream.Get<uint8_t>();
    if (key < DHANYA_AX_FIRST_STRING) {
      node->mInts.AppendElement(
          AxSource::Attr<int32_t>{key, aStream.Get<int32_t>()});
    } else if (key < DHANYA_AX_FIRST_FLOAT) {
      auto attr = node->mStrings.AppendElement(
          AxSource::Attr<nsCString>{key, nsCString()});
      aStream.Str(attr->mValue);
    } else if (key < DHANYA_AX_FIRST_LIST) {
      node->mFloats.AppendElement(
          AxSource::Attr<float>{key, aStream.Float()});
    } else {
      auto attr = node->mLists.AppendElement();
      attr->mKey = key;
      aStream.Ints(attr->mValue);
    }
  }
  return node.forget();
}

}  // namespace

AxModel::Tree* AxModel::GetTree(uint32_t aNumber) {
  if (!aNumber) {
    return nullptr;
  }
  if (auto entry = mTrees.Lookup(aNumber)) {
    return entry->get();
  }
  if (mTrees.Count() >= DHANYA_AX_MAX_TREES) {
    return nullptr;  // that frame stays empty
  }
  return mTrees.InsertOrUpdate(aNumber, std::make_unique<Tree>()).get();
}

/** After a navigation: keeps the new page's own frames only. */
void AxModel::DropOtherPages() {
  mTrees.RemoveIf([&](auto& aEntry) {
    uint32_t number = aEntry.Key();
    // Up the parents; the count ends cycles.
    for (uint32_t i = 0; i < DHANYA_AX_MAX_TREES && number; ++i) {
      if (number == mTop) {
        return false;
      }
      auto parent = mTrees.Lookup(number);
      number = parent ? (*parent)->mParent : 0;
    }
    return true;
  });
}

bool AxModel::Apply(Span<const uint8_t> aStream) {
  if (aStream.Length() > DHANYA_AX_MAX_STREAM) {
    return false;
  }
  Stream s(aStream);
  bool newPage = false;
  while (s.Left() && !s.Failed()) {
    switch (s.Get<uint8_t>()) {
      case DHANYA_AX_TREE: {
        const uint32_t number = s.Get<uint32_t>();
        Tree scratch;
        Tree* tree = GetTree(number);
        if (!tree) {
          tree = &scratch;
        }
        tree->mParent = s.Get<uint32_t>();
        tree->mFocusedTree = s.Get<uint32_t>();
        tree->mLoaded = s.Get<uint8_t>() != 0;
        tree->mFocusId = s.Get<int32_t>();
        tree->mAnchorId = s.Get<int32_t>();
        tree->mAnchorOffset = s.Get<int32_t>();
        tree->mCaretId = s.Get<int32_t>();
        tree->mCaretOffset = s.Get<int32_t>();
        s.Str(tree->mURL);
        s.Str(tree->mTitle);
        s.Str(tree->mMimeType);
        if (!tree->mParent && number && number != mTop) {
          mTop = number;
          mHasScroll = false;
          newPage = true;
          if (tree == &scratch) {
            // The limit was old pages' frames: make room for this one.
            mTrees.Clear();
            mTrees.InsertOrUpdate(number, std::make_unique<Tree>(std::move(scratch)));
          }
        }
        break;
      }
      case DHANYA_AX_NODES: {
        const uint32_t number = s.Get<uint32_t>();
        Tree* tree = GetTree(number);
        s.Get<int32_t>();  // the cleared node's children come again if alive
        const int32_t root = s.Get<int32_t>();
        const uint32_t count = s.Get<uint32_t>();
        if (tree && root) {
          tree->mRoot = root;
        }
        for (uint32_t i = 0; i < count && !s.Failed(); ++i) {
          Entry entry;
          entry.mSource = ReadNode(s, entry.mBounds);
          if (s.Failed() || !tree || !entry.mSource->mId) {
            continue;
          }
          entry.mScrollX = entry.mSource->Int(DHANYA_AX_SCROLL_X);
          entry.mScrollY = entry.mSource->Int(DHANYA_AX_SCROLL_Y);
          const uint32_t id = uint32_t(entry.mSource->mId);
          if (number == mTop && int32_t(id) == tree->mRoot) {
            mHasScroll = false;
          }
          if (tree->mNodes.Count() >= DHANYA_AX_MAX_NODES &&
              !tree->mNodes.Contains(id)) {
            continue;
          }
          tree->mNodes.InsertOrUpdate(id, std::move(entry));
        }
        break;
      }
      case DHANYA_AX_LOCATION: {
        Tree* tree = GetTree(s.Get<uint32_t>());
        const uint32_t id = uint32_t(s.Get<int32_t>());
        AxBounds bounds;
        s.Bounds(bounds);
        if (tree) {
          if (auto entry = tree->mNodes.Lookup(id)) {
            entry->mBounds = bounds;
          }
        }
        break;
      }
      case DHANYA_AX_EVENT: {
        const uint32_t tree = s.Get<uint32_t>();
        const uint8_t type = s.Get<uint8_t>();
        const int32_t id = s.Get<int32_t>();
        if (type && type < DHANYA_AX_EVENT_COUNT && mEvents.Length() < 1000) {
          mEvents.AppendElement(AxEvent{type, MakeId(tree, id)});
        }
        break;
      }
      case DHANYA_AX_SCROLL:
        mScrollX = s.Float();
        mScrollY = s.Float();
        mHasScroll = true;
        break;
      case DHANYA_AX_SCROLL_OFFSET: {
        const uint32_t number = s.Get<uint32_t>();
        const uint32_t id = uint32_t(s.Get<int32_t>());
        const int32_t x = s.Get<int32_t>();
        const int32_t y = s.Get<int32_t>();
        if (Tree* tree = GetTree(number)) {
          if (auto entry = tree->mNodes.Lookup(id)) {
            entry->mScrollX = x;
            entry->mScrollY = y;
          }
          if (number == mTop && int32_t(id) == tree->mRoot) {
            mHasScroll = false;
          }
        }
        break;
      }
      default:
        return false;
    }
  }
  if (s.Failed()) {
    return false;
  }
  if (newPage) {
    DropOtherPages();
  }
  return true;
}

// Roles
// -----

namespace {

struct RoleInfo {
  role mRole;
  uint32_t mGenericTypes = eHyperText;
  AccType mType = eNoType;
};

RoleInfo InfoFor(const AxSource& aNode) {
  switch (aNode.mRole) {
    case DHANYA_AX_ROLE_ALERT:
      return {roles::ALERT, eHyperText | eAlert};
    case DHANYA_AX_ROLE_ALERT_DIALOG:
    case DHANYA_AX_ROLE_DIALOG:
      return {roles::DIALOG};
    case DHANYA_AX_ROLE_APPLICATION:
      return {roles::APPLICATION};
    case DHANYA_AX_ROLE_ARTICLE:
    case DHANYA_AX_ROLE_COMMENT:
      return {aNode.mRole == DHANYA_AX_ROLE_COMMENT ? roles::COMMENT
                                                    : roles::ARTICLE};
    case DHANYA_AX_ROLE_AUDIO:
    case DHANYA_AX_ROLE_VIDEO:
      return {roles::GROUPING};
    case DHANYA_AX_ROLE_BANNER:
    case DHANYA_AX_ROLE_COMPLEMENTARY:
    case DHANYA_AX_ROLE_CONTENT_INFO:
    case DHANYA_AX_ROLE_MAIN:
    case DHANYA_AX_ROLE_SEARCH:
      return {roles::LANDMARK, eHyperText | eLandmark};
    case DHANYA_AX_ROLE_NAVIGATION:
      return {roles::NAVIGATION, eHyperText | eLandmark};
    case DHANYA_AX_ROLE_REGION:
      return {roles::REGION, eHyperText | eLandmark};
    case DHANYA_AX_ROLE_FORM:
      return {aNode.Str(DHANYA_AX_NAME).IsEmpty() ? roles::FORM
                                                  : roles::FORM_LANDMARK};
    case DHANYA_AX_ROLE_BLOCKQUOTE:
      return {roles::BLOCKQUOTE};
    case DHANYA_AX_ROLE_BUTTON:
      return {roles::PUSHBUTTON, eHyperText | eButton, eHTMLButtonType};
    case DHANYA_AX_ROLE_POP_UP_BUTTON:
      return {roles::BUTTONMENU, eHyperText | eButton | eMenuButton,
              eHTMLButtonType};
    case DHANYA_AX_ROLE_TOGGLE_BUTTON:
      return {roles::TOGGLE_BUTTON, eHyperText | eButton, eHTMLButtonType};
    case DHANYA_AX_ROLE_COLOR_WELL:
      return {roles::PUSHBUTTON, eHyperText | eButton};
    case DHANYA_AX_ROLE_DISCLOSURE_TRIANGLE:
    case DHANYA_AX_ROLE_DISCLOSURE_TRIANGLE_GROUPED:
      return {roles::SUMMARY, eHyperText | eButton};
    case DHANYA_AX_ROLE_DETAILS:
      return {roles::DETAILS};
    case DHANYA_AX_ROLE_CANVAS:
      return {roles::CANVAS};
    case DHANYA_AX_ROLE_CAPTION:
      return {roles::CAPTION, eHyperText, eHTMLCaptionType};
    case DHANYA_AX_ROLE_FIGCAPTION:
      return {roles::CAPTION};
    case DHANYA_AX_ROLE_FIGURE:
      return {roles::FIGURE};
    case DHANYA_AX_ROLE_CELL:
    case DHANYA_AX_ROLE_LAYOUT_TABLE_CELL:
      return {roles::CELL, eHyperText | eTableCell, eHTMLTableCellType};
    case DHANYA_AX_ROLE_GRID_CELL:
      return {roles::GRID_CELL, eHyperText | eTableCell, eHTMLTableCellType};
    case DHANYA_AX_ROLE_COLUMN_HEADER:
      return {roles::COLUMNHEADER, eHyperText | eTableCell, eHTMLTableCellType};
    case DHANYA_AX_ROLE_ROW_HEADER:
      return {roles::ROWHEADER, eHyperText | eTableCell, eHTMLTableCellType};
    case DHANYA_AX_ROLE_ROW:
    case DHANYA_AX_ROLE_LAYOUT_TABLE_ROW:
      return {roles::ROW, eHyperText | eTableRow, eHTMLTableRowType};
    case DHANYA_AX_ROLE_ROW_GROUP:
      return {roles::ROWGROUP};
    case DHANYA_AX_ROLE_TABLE:
    case DHANYA_AX_ROLE_LAYOUT_TABLE:
      return {roles::TABLE, eHyperText | eTable, eHTMLTableType};
    case DHANYA_AX_ROLE_GRID:
      return {roles::GRID, eHyperText | eTable | eSelect, eHTMLTableType};
    case DHANYA_AX_ROLE_TREE_GRID:
      return {roles::TREE_TABLE, eHyperText | eTable | eSelect, eHTMLTableType};
    case DHANYA_AX_ROLE_CHECK_BOX:
      return {roles::CHECKBUTTON, 0, eHTMLCheckboxType};
    case DHANYA_AX_ROLE_SWITCH:
      return {roles::SWITCH, 0};
    case DHANYA_AX_ROLE_RADIO_BUTTON:
      return {roles::RADIOBUTTON, 0};
    case DHANYA_AX_ROLE_RADIO_GROUP:
      return {roles::RADIO_GROUP};
    case DHANYA_AX_ROLE_CODE:
      return {roles::CODE};
    case DHANYA_AX_ROLE_COMBO_BOX_GROUPING:
    case DHANYA_AX_ROLE_TEXT_FIELD_WITH_COMBO_BOX:
      return {roles::EDITCOMBOBOX, eHyperText | eCombobox};
    case DHANYA_AX_ROLE_COMBO_BOX_MENU_BUTTON:
      return {roles::COMBOBOX, eHyperText | eCombobox};
    case DHANYA_AX_ROLE_COMBO_BOX_SELECT:
      return {roles::COMBOBOX, eCombobox, eHTMLComboboxType};
    case DHANYA_AX_ROLE_MENU_LIST_POPUP:
      return {roles::COMBOBOX_LIST, eSelect | eListControl};
    case DHANYA_AX_ROLE_MENU_LIST_OPTION:
      return {roles::COMBOBOX_OPTION};
    case DHANYA_AX_ROLE_LIST_BOX:
      return {roles::LISTBOX, eSelect | eListControl};
    case DHANYA_AX_ROLE_LIST_BOX_OPTION:
      return {roles::OPTION};
    case DHANYA_AX_ROLE_CONTENT_DELETION:
      return {roles::CONTENT_DELETION};
    case DHANYA_AX_ROLE_CONTENT_INSERTION:
      return {roles::CONTENT_INSERTION};
    case DHANYA_AX_ROLE_SUGGESTION:
      return {roles::SUGGESTION};
    case DHANYA_AX_ROLE_DATE:
    case DHANYA_AX_ROLE_DATE_TIME:
      return {roles::DATE_EDITOR, eHyperText, eHTMLDateTimeFieldType};
    case DHANYA_AX_ROLE_INPUT_TIME:
      return {roles::TIME_EDITOR, eHyperText, eHTMLDateTimeFieldType};
    case DHANYA_AX_ROLE_TIME:
      return {roles::TIME};
    case DHANYA_AX_ROLE_DEFINITION:
    case DHANYA_AX_ROLE_DESCRIPTION_LIST_DETAILS_DEPRECATED:
      return {roles::DEFINITION};
    case DHANYA_AX_ROLE_TERM:
    case DHANYA_AX_ROLE_DESCRIPTION_LIST_TERM_DEPRECATED:
      return {roles::TERM};
    case DHANYA_AX_ROLE_DESCRIPTION_LIST:
      return {roles::DEFINITION_LIST, eHyperText | eList};
    case DHANYA_AX_ROLE_DOCUMENT:
    case DHANYA_AX_ROLE_ROOT_WEB_AREA:  // of a frame
    case DHANYA_AX_ROLE_PDF_ROOT:
      return {roles::NON_NATIVE_DOCUMENT};
    case DHANYA_AX_ROLE_EMBEDDED_OBJECT:
    case DHANYA_AX_ROLE_PLUGIN_OBJECT:
      return {roles::GROUPING};
    case DHANYA_AX_ROLE_EMPHASIS:
      return {roles::EMPHASIS};
    case DHANYA_AX_ROLE_STRONG:
      return {roles::STRONG};
    case DHANYA_AX_ROLE_FOOTER:
    case DHANYA_AX_ROLE_SECTION_FOOTER:
      return {roles::SECTION_FOOTER};
    case DHANYA_AX_ROLE_HEADER:
    case DHANYA_AX_ROLE_SECTION_HEADER:
      return {roles::SECTION_HEADER};
    case DHANYA_AX_ROLE_GROUP:
    case DHANYA_AX_ROLE_FEED:
      return {roles::GROUPING};
    case DHANYA_AX_ROLE_HEADING:
      return {roles::HEADING};
    case DHANYA_AX_ROLE_IFRAME:
    case DHANYA_AX_ROLE_IFRAME_PRESENTATIONAL:
    case DHANYA_AX_ROLE_WEB_VIEW:
      return {roles::INTERNAL_FRAME};
    case DHANYA_AX_ROLE_IMAGE:
    case DHANYA_AX_ROLE_GRAPHICS_SYMBOL:
      return {roles::GRAPHIC, 0, eImageType};
    case DHANYA_AX_ROLE_SVG_ROOT:
    case DHANYA_AX_ROLE_GRAPHICS_DOCUMENT:
    case DHANYA_AX_ROLE_GRAPHICS_OBJECT:
      return {roles::DIAGRAM};
    case DHANYA_AX_ROLE_KEYBOARD:
    case DHANYA_AX_ROLE_PARAGRAPH:
      return {roles::PARAGRAPH};
    case DHANYA_AX_ROLE_LABEL_TEXT:
    case DHANYA_AX_ROLE_LEGEND:
      return {roles::LABEL};
    case DHANYA_AX_ROLE_LINK:
    case DHANYA_AX_ROLE_DOC_BACK_LINK:
    case DHANYA_AX_ROLE_DOC_BIBLIO_REF:
    case DHANYA_AX_ROLE_DOC_GLOSSREF:
    case DHANYA_AX_ROLE_DOC_NOTE_REF:
      return {roles::LINK, eHyperText, eHTMLLinkType};
    case DHANYA_AX_ROLE_LIST:
    case DHANYA_AX_ROLE_LIST_GRID:
    case DHANYA_AX_ROLE_DIRECTORY_DEPRECATED:
      return {roles::LIST, eHyperText | eList};
    case DHANYA_AX_ROLE_LIST_ITEM:
      return {roles::LISTITEM, eHyperText, eHTMLLiType};
    case DHANYA_AX_ROLE_MARK:
      return {roles::MARK};
    case DHANYA_AX_ROLE_MATH:
    case DHANYA_AX_ROLE_MATHML_MATH:
      return {roles::MATHML_MATH};
    case DHANYA_AX_ROLE_MATHML_FRACTION:
      return {roles::MATHML_FRACTION};
    case DHANYA_AX_ROLE_MATHML_IDENTIFIER:
      return {roles::MATHML_IDENTIFIER};
    case DHANYA_AX_ROLE_MATHML_MULTISCRIPTS:
      return {roles::MATHML_MULTISCRIPTS};
    case DHANYA_AX_ROLE_MATHML_NUMBER:
      return {roles::MATHML_NUMBER};
    case DHANYA_AX_ROLE_MATHML_OPERATOR:
      return {roles::MATHML_OPERATOR};
    case DHANYA_AX_ROLE_MATHML_OVER:
      return {roles::MATHML_OVER};
    case DHANYA_AX_ROLE_MATHML_ROOT:
      return {roles::MATHML_ROOT};
    case DHANYA_AX_ROLE_MATHML_ROW:
      return {roles::MATHML_ROW};
    case DHANYA_AX_ROLE_MATHML_SQUARE_ROOT:
      return {roles::MATHML_SQUARE_ROOT};
    case DHANYA_AX_ROLE_MATHML_SUB:
      return {roles::MATHML_SUB};
    case DHANYA_AX_ROLE_MATHML_SUB_SUP:
      return {roles::MATHML_SUB_SUP};
    case DHANYA_AX_ROLE_MATHML_SUP:
      return {roles::MATHML_SUP};
    case DHANYA_AX_ROLE_MATHML_TABLE:
      return {roles::MATHML_TABLE, eHyperText | eTable};
    case DHANYA_AX_ROLE_MATHML_TABLE_ROW:
      return {roles::MATHML_TABLE_ROW, eHyperText | eTableRow};
    case DHANYA_AX_ROLE_MATHML_TABLE_CELL:
      return {roles::MATHML_CELL, eHyperText | eTableCell};
    case DHANYA_AX_ROLE_MATHML_STRING_LITERAL:
    case DHANYA_AX_ROLE_MATHML_TEXT:
      return {roles::MATHML_TEXT};
    case DHANYA_AX_ROLE_MATHML_UNDER:
      return {roles::MATHML_UNDER};
    case DHANYA_AX_ROLE_MATHML_UNDER_OVER:
      return {roles::MATHML_UNDER_OVER};
    case DHANYA_AX_ROLE_MENU:
      return {roles::MENUPOPUP, eHyperText | eSelect};
    case DHANYA_AX_ROLE_MENU_BAR:
      return {roles::MENUBAR, eHyperText | eSelect};
    case DHANYA_AX_ROLE_MENU_ITEM:
      return {aNode.Int(DHANYA_AX_HAS_POPUP) ? roles::PARENT_MENUITEM
                                             : roles::MENUITEM};
    case DHANYA_AX_ROLE_MENU_ITEM_CHECK_BOX:
      return {roles::CHECK_MENU_ITEM};
    case DHANYA_AX_ROLE_MENU_ITEM_RADIO:
      return {roles::RADIO_MENU_ITEM};
    case DHANYA_AX_ROLE_MENU_ITEM_SEPARATOR:
    case DHANYA_AX_ROLE_SPLITTER:
      return {roles::SEPARATOR, 0, eHTMLHRType};
    case DHANYA_AX_ROLE_METER:
      return {roles::METER, eNumericValue};
    case DHANYA_AX_ROLE_NOTE:
      return {roles::NOTE};
    case DHANYA_AX_ROLE_DOC_FOOTNOTE:
      return {roles::FOOTNOTE};
    case DHANYA_AX_ROLE_PROGRESS_INDICATOR:
      return {roles::PROGRESSBAR, eNumericValue, eProgressType};
    case DHANYA_AX_ROLE_SCROLL_BAR:
      return {roles::SCROLLBAR, eNumericValue};
    case DHANYA_AX_ROLE_SLIDER:
      return {roles::SLIDER, eNumericValue, eHTMLRangeType};
    case DHANYA_AX_ROLE_SPIN_BUTTON:
      return {roles::SPINBUTTON, eHyperText | eNumericValue, eHTMLSpinnerType};
    case DHANYA_AX_ROLE_LOG:
    case DHANYA_AX_ROLE_MARQUEE:
      return {aNode.mRole == DHANYA_AX_ROLE_LOG ? roles::SECTION
                                                : roles::ANIMATION};
    case DHANYA_AX_ROLE_STATUS:
    case DHANYA_AX_ROLE_TIMER:
      return {roles::STATUSBAR};
    case DHANYA_AX_ROLE_SUBSCRIPT:
      return {roles::SUBSCRIPT};
    case DHANYA_AX_ROLE_SUPERSCRIPT:
      return {roles::SUPERSCRIPT};
    case DHANYA_AX_ROLE_TAB:
      return {roles::PAGETAB};
    case DHANYA_AX_ROLE_TAB_LIST:
      return {roles::PAGETABLIST, eHyperText | eSelect};
    case DHANYA_AX_ROLE_TAB_PANEL:
      return {roles::PROPERTYPAGE};
    case DHANYA_AX_ROLE_SEARCH_BOX:
    case DHANYA_AX_ROLE_TEXT_FIELD: {
      const nsCString& tag = aNode.Str(DHANYA_AX_HTML_TAG);
      const bool native = tag.EqualsLiteral("input") ||
                          tag.EqualsLiteral("textarea");
      if (aNode.Is(DHANYA_AX_STATE_PROTECTED)) {
        return {roles::PASSWORD_TEXT, eHyperText,
                native ? eHTMLTextPasswordFieldType : eNoType};
      }
      return {aNode.mRole == DHANYA_AX_ROLE_SEARCH_BOX ? roles::SEARCHBOX
                                                       : roles::ENTRY,
              eHyperText, native ? eHTMLTextFieldType : eNoType};
    }
    case DHANYA_AX_ROLE_TOOLBAR:
      return {roles::TOOLBAR};
    case DHANYA_AX_ROLE_TOOLTIP:
      return {roles::TOOLTIP};
    case DHANYA_AX_ROLE_TREE:
      return {roles::OUTLINE, eHyperText | eSelect};
    case DHANYA_AX_ROLE_TREE_ITEM:
      return {roles::OUTLINEITEM};
    case DHANYA_AX_ROLE_STATIC_TEXT:
      return {roles::TEXT_LEAF, eText, eTextLeafType};
    case DHANYA_AX_ROLE_LINE_BREAK:
      return {roles::WHITESPACE, eText, eHTMLBRType};
    case DHANYA_AX_ROLE_LIST_MARKER:
      return {roles::LISTITEM_MARKER, eText, eHTMLListBulletType};
    case DHANYA_AX_ROLE_GENERIC_CONTAINER:
    case DHANYA_AX_ROLE_NONE:
    case DHANYA_AX_ROLE_UNKNOWN: {
      const nsCString& display = aNode.Str(DHANYA_AX_DISPLAY);
      return {StringBeginsWith(display, "inline"_ns) ? roles::TEXT
                                                     : roles::SECTION};
    }
    default:
      return {roles::SECTION};
  }
}

/** Nodes with no counterpart in Gecko's tree, with all below them. */
bool IsDropped(const AxSource& aNode) {
  switch (aNode.mRole) {
    case DHANYA_AX_ROLE_INLINE_TEXT_BOX:
    case DHANYA_AX_ROLE_COLUMN:
    case DHANYA_AX_ROLE_TABLE_HEADER_CONTAINER:
    case DHANYA_AX_ROLE_CARET:
      return true;
    case DHANYA_AX_ROLE_STATIC_TEXT:
    case DHANYA_AX_ROLE_LIST_MARKER:
      return aNode.Str(DHANYA_AX_NAME).IsEmpty();
    default:
      return false;
  }
}

bool IsSelectable(const AxNode& aNode) {
  switch (aNode.mRole) {
    case roles::OPTION:
    case roles::COMBOBOX_OPTION:
    case roles::PAGETAB:
    case roles::OUTLINEITEM:
    case roles::GRID_CELL:
      return true;
    default:
      return false;
  }
}

uint64_t StatesFor(const AxNode& aNode) {
  const AxSource& src = *aNode.mSource;
  static constexpr struct {
    int mFrom;
    uint64_t mTo;
  } kStates[] = {
      {DHANYA_AX_STATE_COLLAPSED, states::EXPANDABLE},
      {DHANYA_AX_STATE_DEFAULT, states::DEFAULT},
      {DHANYA_AX_STATE_EDITABLE, states::EDITABLE},
      {DHANYA_AX_STATE_EXPANDED, states::EXPANDABLE | states::EXPANDED},
      {DHANYA_AX_STATE_FOCUSABLE, states::FOCUSABLE},
      {DHANYA_AX_STATE_HORIZONTAL, states::HORIZONTAL},
      {DHANYA_AX_STATE_LINKED, states::LINKED},
      {DHANYA_AX_STATE_MULTILINE, states::MULTI_LINE},
      {DHANYA_AX_STATE_MULTISELECTABLE,
       states::MULTISELECTABLE | states::EXTSELECTABLE},
      {DHANYA_AX_STATE_PROTECTED, states::PROTECTED},
      {DHANYA_AX_STATE_REQUIRED, states::REQUIRED},
      {DHANYA_AX_STATE_VERTICAL, states::VERTICAL},
      {DHANYA_AX_STATE_VISITED, states::TRAVERSED},
  };
  uint64_t state = 0;
  for (const auto& entry : kStates) {
    if (src.Is(entry.mFrom)) {
      state |= entry.mTo;
    }
  }
  switch (src.Int(DHANYA_AX_RESTRICTION)) {
    case 1:
      state |= states::READONLY;
      break;
    case 2:
      state |= states::UNAVAILABLE;
      break;
  }
  switch (aNode.mRole) {
    case roles::CHECKBUTTON:
    case roles::RADIOBUTTON:
    case roles::SWITCH:
    case roles::CHECK_MENU_ITEM:
    case roles::RADIO_MENU_ITEM:
      state |= states::CHECKABLE;
      break;
    case roles::ENTRY:
    case roles::SEARCHBOX:
    case roles::PASSWORD_TEXT:
      if (!(state & states::MULTI_LINE)) {
        state |= states::SINGLE_LINE;
      }
      break;
    case roles::LINK:
      state |= states::LINKED;
      break;
    default:
      break;
  }
  const uint64_t on = aNode.mRole == roles::TOGGLE_BUTTON
                          ? states::PRESSED
                          : states::CHECKABLE | states::CHECKED;
  switch (src.Int(DHANYA_AX_CHECKED_STATE)) {
    case 2:
      state |= on;
      break;
    case 3:
      state |= states::MIXED | (on & states::CHECKABLE);
      break;
  }
  if (src.Int(DHANYA_AX_HAS_POPUP)) {
    state |= states::HASPOPUP;
  }
  if (src.Int(DHANYA_AX_INVALID_STATE) == 2) {
    state |= states::INVALID;
  }
  if (src.Int(DHANYA_AX_ARIA_CURRENT_STATE) > 1) {
    state |= states::CURRENT;
  }
  if (IsSelectable(aNode)) {
    state |= states::SELECTABLE;
  }
  if (src.Int(DHANYA_AX_SELECTED)) {
    state |= states::SELECTABLE | states::SELECTED;
  }
  if (src.Int(DHANYA_AX_BUSY)) {
    state |= states::BUSY;
  }
  if (src.Int(DHANYA_AX_MODAL)) {
    state |= states::MODAL;
  }
  if (!src.Str(DHANYA_AX_AUTO_COMPLETE).IsEmpty() &&
      (state & states::EDITABLE)) {
    state |= states::SUPPORTS_AUTOCOMPLETION;
  }
  if (aNode.IsHyperText()) {
    state |= states::SELECTABLE_TEXT;
  }
  if (!(state & states::UNAVAILABLE)) {
    state |= states::ENABLED;
  }
  return state;
}

/** Device px to app units, bounded so that sums can't overflow. */
int32_t ToAppUnits(double aPixels, int32_t aPerPixel) {
  const double units = aPixels * aPerPixel;
  constexpr double kMax = 1 << 28;
  return std::isfinite(units) ? int32_t(std::clamp(units, -kMax, kMax)) : 0;
}

// Deeper pages are cut there: Gecko's accessibility code recurses.
constexpr uint32_t kMaxDepth = 400;

}  // namespace

// Derive
// ------

class AxModel::Builder {
 public:
  Builder(AxModel& aModel, AxDocument& aDoc) : mModel(aModel), mDoc(aDoc) {}

  void Build(double aWidth, double aHeight);

 private:
  struct Context {
    uint32_t mParent = 0;
    uint32_t mDepth = 0;
    bool mTextOnly = false;  // inside a text field: only its text
    bool mInTable = false;
    bool mInRow = false;
  };
  /** Where a source node ended up, for the ends of the selection. */
  struct Place {
    uint32_t mNode;        // its accessible, or the one it is spliced into
    uint32_t mFirstChild;  // spliced in: the part of mNode's children
    uint32_t mEndChild;
    bool mSpliced;
  };
  struct TreeState {
    Tree* mTree;
    AxRect mOrigin;
    nsTHashMap<uint32_t, Place> mPlaces;  // also: what was visited
    nsTHashMap<uint32_t, AxRect> mRects;
  };

  void AddTree(uint32_t aNumber, const Context& aContext,
               const AxRect& aOrigin);
  void AddNode(uint32_t aNumber, TreeState& aTree, int32_t aId,
               Context aContext);
  void AddChildren(uint32_t aNumber, TreeState& aTree, const AxSource& aSource,
                   const Context& aContext);
  void AddBoxes(TreeState& aTree, AxNode& aNode);
  AxRect Absolute(TreeState& aTree, const Entry& aEntry);
  AxPoint Point(uint32_t aNumber, int32_t aId, int32_t aOffset);

  AxModel& mModel;
  AxDocument& mDoc;
  nsTHashMap<uint32_t, UniquePtr<TreeState>> mStates;
};

AxRect AxModel::Builder::Absolute(TreeState& aTree, const Entry& aEntry) {
  const uint32_t id = uint32_t(aEntry.mSource->mId);
  if (auto known = aTree.mRects.Lookup(id)) {
    return *known;
  }
  // As AXTree::RelativeToTreeBounds, without clipping.
  const AxBounds* b = &aEntry.mBounds;
  AxRect rect{b->mX, b->mY, b->mWidth, b->mHeight};
  uint32_t current = id;
  for (int i = 0; i < 100; ++i) {
    if (b->mHasTransform) {
      const float* m = b->mTransform;
      const double x[] = {rect.mX, rect.mX + rect.mWidth};
      const double y[] = {rect.mY, rect.mY + rect.mHeight};
      double left = INFINITY, top = INFINITY, right = -INFINITY,
             bottom = -INFINITY;
      for (double px : x) {
        for (double py : y) {
          const double tx = m[0] * px + m[2] * py + m[4];
          const double ty = m[1] * px + m[3] * py + m[5];
          left = std::min(left, tx);
          right = std::max(right, tx);
          top = std::min(top, ty);
          bottom = std::max(bottom, ty);
        }
      }
      rect = {left, top, right - left, bottom - top};
    }
    const uint32_t root = uint32_t(aTree.mTree->mRoot);
    uint32_t containerId = uint32_t(b->mContainer);
    if (!aTree.mTree->mNodes.Contains(containerId)) {
      containerId = root;
    }
    auto container = aTree.mTree->mNodes.Lookup(containerId);
    if (!container || containerId == current) {
      break;
    }
    b = &container->mBounds;
    double scrollX = container->mScrollX;
    double scrollY = container->mScrollY;
    if (containerId == root && mModel.mHasScroll &&
        aTree.mTree == mModel.GetTree(mModel.mTop)) {
      scrollX = mModel.mScrollX;
      scrollY = mModel.mScrollY;
    }
    rect.mX += b->mX - scrollX;
    rect.mY += b->mY - scrollY;
    current = containerId;
    if (current == root) {
      break;
    }
  }
  rect.mX += aTree.mOrigin.mX;
  rect.mY += aTree.mOrigin.mY;
  aTree.mRects.InsertOrUpdate(id, rect);
  return rect;
}

void AxModel::Builder::AddBoxes(TreeState& aTree, AxNode& aNode) {
  for (int32_t id : aNode.mSource->mChildren) {
    auto entry = aTree.mTree->mNodes.Lookup(uint32_t(id));
    if (!entry || entry->mSource->mRole != DHANYA_AX_ROLE_INLINE_TEXT_BOX) {
      continue;
    }
    const AxRect rect = Absolute(aTree, *entry);
    aNode.mBoxes.AppendElement(AxTextBox{
        entry->mSource, float(rect.mX - aNode.mAbsolute.mX),
        float(rect.mY - aNode.mAbsolute.mY), float(rect.mWidth),
        float(rect.mHeight),
        !entry->mSource->Int(DHANYA_AX_PREVIOUS_ON_LINE_ID)});
  }
}

void AxModel::Builder::AddTree(uint32_t aNumber, const Context& aContext,
                               const AxRect& aOrigin) {
  auto tree = mModel.mTrees.Lookup(aNumber);
  if (!tree || mStates.Contains(aNumber)) {
    return;  // not there yet, or a frame that claims to hold itself
  }
  auto& state = mStates.InsertOrUpdate(aNumber, std::make_unique<TreeState>());
  TreeState* raw = state.get();
  raw->mTree = tree->get();
  raw->mOrigin = aOrigin;
  AddNode(aNumber, *raw, raw->mTree->mRoot, aContext);
}

void AxModel::Builder::AddChildren(uint32_t aNumber, TreeState& aTree,
                                   const AxSource& aSource,
                                   const Context& aContext) {
  for (int32_t child : aSource.mChildren) {
    AddNode(aNumber, aTree, child, aContext);
  }
}

void AxModel::Builder::AddNode(uint32_t aNumber, TreeState& aTree, int32_t aId,
                               Context aContext) {
  auto found = aTree.mTree->mNodes.Lookup(uint32_t(aId));
  if (!found || aTree.mPlaces.Contains(uint32_t(aId)) ||
      aContext.mDepth > kMaxDepth ||
      mDoc.mNodes.Length() >= DHANYA_AX_MAX_NODES) {
    return;
  }
  RefPtr<AxSource> src = found->mSource;
  const uint32_t place = mDoc.mNodes[aContext.mParent].mChildren.Length();
  aTree.mPlaces.InsertOrUpdate(uint32_t(aId),
                               Place{aContext.mParent, place, place, true});
  if (IsDropped(*src)) {
    return;
  }

  const bool isTop = aNumber == mModel.mTop && aId == aTree.mTree->mRoot;
  RoleInfo info = isTop ? RoleInfo{roles::DOCUMENT} : InfoFor(*src);
  const bool spliced =
      !isTop &&
      (src->Is(DHANYA_AX_STATE_IGNORED) ||
       (aContext.mTextOnly && !(info.mGenericTypes & eText)));
  ++aContext.mDepth;
  if (spliced) {
    AddChildren(aNumber, aTree, *src, aContext);
    auto entry = aTree.mPlaces.Lookup(uint32_t(aId));
    entry->mEndChild = mDoc.mNodes[aContext.mParent].mChildren.Length();
    return;
  }

  // Table parts only count inside a table: Gecko looks for it from them.
  if ((info.mGenericTypes & eTableRow) && !aContext.mInTable) {
    info = {roles::SECTION};
  } else if ((info.mGenericTypes & eTableCell) && !aContext.mInRow) {
    info = {roles::SECTION};
  }

  uint32_t index = 0;
  if (!isTop) {
    index = mDoc.mNodes.Length();
    mDoc.mNodes.AppendElement();
    mDoc.mNodes[aContext.mParent].mChildren.AppendElement(index);
  }
  aTree.mPlaces.InsertOrUpdate(uint32_t(aId), Place{index, 0, 0, false});
  {
    AxNode& node = mDoc.mNodes[index];
    node.mId = isTop ? 0 : MakeId(aNumber, aId);
    node.mSource = src;
    node.mTree = aNumber;
    node.mParent = aContext.mParent;
    node.mIndexInParent = place;
    node.mRole = info.mRole;
    node.mType = info.mType;
    node.mGenericTypes = info.mGenericTypes;
    node.mRoleMap = aria::NO_ROLE_MAP_ENTRY_INDEX;
    const nsCString& ariaRole = src->Str(DHANYA_AX_ROLE);
    if (!isTop && !ariaRole.IsEmpty() && ariaRole.Length() < 200) {
      node.mRoleMap = aria::GetFirstValidRoleMapIndexExcluding(
          NS_ConvertUTF8toUTF16(ariaRole), {});
    }
    node.mStates = StatesFor(node);
    if (isTop && !(node.mStates & states::EDITABLE)) {
      node.mStates |= states::READONLY;
    }
    if (isTop && !aTree.mTree->mLoaded) {
      node.mStates |= states::BUSY;
    }
    node.mAbsolute = isTop ? node.mAbsolute : Absolute(aTree, *found);
    const AxRect& parent = mDoc.mNodes[aContext.mParent].mAbsolute;
    const int32_t units = mDoc.mAppUnitsPerPixel;
    if (!isTop) {
      node.mRect[0] = ToAppUnits(node.mAbsolute.mX - parent.mX, units);
      node.mRect[1] = ToAppUnits(node.mAbsolute.mY - parent.mY, units);
    }
    node.mRect[2] = ToAppUnits(node.mAbsolute.mWidth, units);
    node.mRect[3] = ToAppUnits(node.mAbsolute.mHeight, units);
    if (node.IsText()) {
      AddBoxes(aTree, node);
    }
  }
  if (!isTop) {
    mDoc.mIndexes.InsertOrUpdate(MakeId(aNumber, aId), index);
  }

  if (!(info.mGenericTypes & eText)) {
    Context inner = aContext;
    inner.mParent = index;
    inner.mInTable = aContext.mInTable || (info.mGenericTypes & eTable);
    inner.mInRow = info.mGenericTypes & eTable
                       ? false
                       : aContext.mInRow || (info.mGenericTypes & eTableRow);
    if (info.mGenericTypes & eTableCell) {
      inner.mInTable = inner.mInRow = false;
    }
    inner.mTextOnly = aContext.mTextOnly || info.mType == eHTMLTextFieldType ||
                      info.mType == eHTMLTextPasswordFieldType ||
                      info.mType == eHTMLSpinnerType;
    const bool leaf =
        info.mType == eImageType ? src->mChildren.IsEmpty()
                                 : !(info.mGenericTypes &
                                     (eHyperText | eCombobox | eSelect));
    // The placeholder is not the field's text.
    const bool emptyField =
        inner.mTextOnly && !src->Str(DHANYA_AX_PLACEHOLDER).IsEmpty() &&
        src->Str(DHANYA_AX_VALUE).IsEmpty();
    if (const int32_t child = src->Int(DHANYA_AX_CHILD_TREE)) {
      AddTree(uint32_t(child), inner, mDoc.mNodes[index].mAbsolute);
    } else if (!leaf && !emptyField) {
      AddChildren(aNumber, aTree, *src, inner);
    }
  }

  AxNode& node = mDoc.mNodes[index];
  constexpr int32_t kFromContents = 4;  // DHANYA_AX_VALUES_NAME_FROM
  node.mUseName = !node.IsText() && !src->Str(DHANYA_AX_NAME).IsEmpty() &&
                  (src->Int(DHANYA_AX_NAME_FROM) != kFromContents ||
                   node.mChildren.IsEmpty());
}

AxPoint AxModel::Builder::Point(uint32_t aNumber, int32_t aId,
                                int32_t aOffset) {
  auto state = mStates.Lookup(aNumber);
  if (!aId || !state || aOffset < 0) {
    return {};
  }
  auto place = (*state)->mPlaces.Lookup(uint32_t(aId));
  if (!place) {
    return {};
  }
  uint32_t index = place->mNode;
  if (!place->mSpliced && mDoc.mNodes[index].IsText()) {
    const AxNode& text = mDoc.mNodes[index];
    const AxNode& parent = mDoc.mNodes[text.mParent];
    return {parent.mId, mDoc.TextOffset(parent, text.mIndexInParent) +
                            int32_t(std::min<uint32_t>(aOffset,
                                                       text.TextLength()))};
  }
  // An element: the offset counts its children in Chromium's tree.
  auto entry = (*state)->mTree->mNodes.Lookup(uint32_t(aId));
  const auto& children = entry->mSource->mChildren;
  uint32_t child = place->mSpliced ? place->mEndChild
                                   : mDoc.mNodes[index].mChildren.Length();
  if (size_t(aOffset) < children.Length()) {
    if (auto at = (*state)->mPlaces.Lookup(uint32_t(children[aOffset]))) {
      if (at->mSpliced) {
        index = at->mNode;
        child = at->mFirstChild;
      } else {
        const AxNode& node = mDoc.mNodes[at->mNode];
        index = node.mParent;
        child = node.mIndexInParent;
      }
    }
  }
  const AxNode& node = mDoc.mNodes[index];
  return {node.mId, mDoc.TextOffset(node, child)};
}

void AxModel::Builder::Build(double aWidth, double aHeight) {
  AxNode* top = mDoc.mNodes.AppendElement();
  top->mAbsolute = {0, 0, aWidth, aHeight};
  AddTree(mModel.mTop, Context{}, AxRect{});

  // Which frame has the focus: down from the top.
  const Tree* tree = mModel.GetTree(mModel.mTop);
  uint32_t focused = tree->mFocusedTree;
  if (!mStates.Contains(focused)) {
    focused = mModel.mTop;
  }
  tree = mModel.GetTree(focused);
  auto state = mStates.Lookup(focused);
  if (auto place = (*state)->mPlaces.Lookup(uint32_t(tree->mFocusId))) {
    mDoc.mFocus = mDoc.mNodes[place->mNode].mId;
    // A list or menu whose focus is kept with aria-activedescendant.
    const AxSource& src = *mDoc.mNodes[place->mNode].mSource;
    if (const int32_t active = src.Int(DHANYA_AX_ACTIVEDESCENDANT_ID)) {
      auto item = (*state)->mPlaces.Lookup(uint32_t(active));
      if (item && !item->mSpliced) {
        mDoc.mFocus = mDoc.mNodes[item->mNode].mId;
      }
    }
  }
  mDoc.mAnchor = Point(focused, tree->mAnchorId, tree->mAnchorOffset);
  mDoc.mCaret = Point(focused, tree->mCaretId, tree->mCaretOffset);
  if (const AxNode* field = mDoc.Find(mDoc.mFocus);
      field && field->IsTextControl()) {
    // Its own selection, as offsets in its value.
    const int32_t length = mDoc.TextOffset(*field, UINT32_MAX);
    mDoc.mAnchor = {field->mId,
                    std::clamp(field->mSource->Int(DHANYA_AX_TEXT_SEL_START),
                               0, length)};
    mDoc.mCaret = {field->mId,
                   std::clamp(field->mSource->Int(DHANYA_AX_TEXT_SEL_END), 0,
                              length)};
  }

  // Later in the page is on top of earlier, and children of their parents.
  for (size_t i = mDoc.mNodes.Length(); i-- > 1;) {
    const AxNode& node = mDoc.mNodes[i];
    const AxRect& r = node.mAbsolute;
    if (r.mX < aWidth && r.mY < aHeight && r.mX + r.mWidth > 0 &&
        r.mY + r.mHeight > 0) {
      mDoc.mOnScreen.AppendElement(node.mId);
    }
  }
  mDoc.mOnScreen.AppendElement(0);

  // Forget the nodes that left the page.
  for (auto& entry : mStates) {
    TreeState& s = *entry.GetData();
    if (s.mTree->mNodes.Count() > 2 * s.mPlaces.Count() + 100) {
      s.mTree->mNodes.RemoveIf([&](auto& aNode) {
        return !s.mPlaces.Contains(aNode.Key()) &&
               aNode.Data().mSource->mRole != DHANYA_AX_ROLE_INLINE_TEXT_BOX;
      });
    }
  }
}

already_AddRefed<AxDocument> AxModel::Derive(double aWidth, double aHeight,
                                             double aDpr) {
  Tree* top = mTop ? GetTree(mTop) : nullptr;
  if (!top || !top->mNodes.Contains(uint32_t(top->mRoot))) {
    return nullptr;
  }
  auto doc = mozilla::MakeRefPtr<AxDocument>();
  doc->mIdentity = MakeId(mTop, top->mRoot);
  doc->mURL = top->mURL;
  doc->mTitle = top->mTitle;
  doc->mMimeType = top->mMimeType;
  doc->mLoaded = top->mLoaded;
  if (aDpr > 0 && std::isfinite(aDpr)) {
    doc->mAppUnitsPerPixel = std::clamp(int32_t(std::lround(60 / aDpr)), 1, 600);
  }
  Builder(*this, *doc).Build(aWidth, aHeight);
  return doc.forget();
}

}  // namespace zen
