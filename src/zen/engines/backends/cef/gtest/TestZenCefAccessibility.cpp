/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// From the host's accessibility stream to the tree Gecko shows: AxModel and
// AxDocument, with well-formed, odd and hostile input. What clients see of it
// is covered by engine_tabs_blink/browser_blink_a11y.js.

#include <cmath>
#include <string>
#include <utility>
#include <vector>

#include "CefAccessibilityTree.h"
#include "CefHostMessages.h"
#include "DhanyaHostIpc.h"
#include "gtest/gtest.h"
#include "mozilla/a11y/States.h"
#include "mozilla/a11y/AccTypes.h"

using namespace zen;
using namespace mozilla::a11y;

namespace {

/** Writes streams the way HostAccessibility.cpp does. */
struct Stream {
  std::string mBytes;

  template <typename T>
  Stream& Put(T aValue) {
    mBytes.append(reinterpret_cast<const char*>(&aValue), sizeof aValue);
    return *this;
  }
  Stream& Str(const std::string& aStr) {
    Put(uint32_t(aStr.size()));
    mBytes += aStr;
    return *this;
  }
  Stream& Bounds(int32_t aContainer, float aX, float aY, float aW, float aH) {
    return Put(aContainer).Put(aX).Put(aY).Put(aW).Put(aH).Put(uint8_t(0));
  }

  Stream& Tree(uint32_t aTree, uint32_t aParent = 0, int32_t aFocus = 0,
               std::pair<int32_t, int32_t> aAnchor = {0, 0},
               std::pair<int32_t, int32_t> aCaret = {0, 0},
               uint32_t aFocusedTree = 0) {
    Put(uint8_t(DHANYA_AX_TREE)).Put(aTree).Put(aParent).Put(aFocusedTree);
    Put(uint8_t(1)).Put(aFocus);
    Put(aAnchor.first).Put(aAnchor.second);
    Put(aCaret.first).Put(aCaret.second);
    return Str("https://example.com/").Str("Title").Str("text/html");
  }
  Stream& Nodes(uint32_t aTree, int32_t aRoot, uint32_t aCount) {
    return Put(uint8_t(DHANYA_AX_NODES))
        .Put(aTree)
        .Put(int32_t(0))
        .Put(aRoot)
        .Put(aCount);
  }

  struct Attrs {
    std::vector<std::pair<uint8_t, int32_t>> mInts;
    std::vector<std::pair<uint8_t, std::string>> mStrs;
    std::vector<std::pair<uint8_t, std::vector<int32_t>>> mLists;
  };
  Stream& Node(int32_t aId, uint8_t aRole, std::vector<int32_t> aChildren,
               const Attrs& aAttrs = {}, uint32_t aStates = 0,
               std::vector<float> aBounds = {0, 0, 10, 10}) {
    Put(aId).Put(aRole).Put(aStates);
    Bounds(0, aBounds[0], aBounds[1], aBounds[2], aBounds[3]);
    Put(uint32_t(aChildren.size()));
    for (int32_t child : aChildren) {
      Put(child);
    }
    Put(uint8_t(aAttrs.mInts.size() + aAttrs.mStrs.size() +
                aAttrs.mLists.size()));
    for (const auto& [key, value] : aAttrs.mInts) {
      Put(key).Put(value);
    }
    for (const auto& [key, value] : aAttrs.mStrs) {
      Put(key).Str(value);
    }
    for (const auto& [key, value] : aAttrs.mLists) {
      Put(key).Put(uint32_t(value.size()));
      for (int32_t v : value) {
        Put(v);
      }
    }
    return *this;
  }
  Stream& Text(int32_t aId, const std::string& aText) {
    return Node(aId, DHANYA_AX_ROLE_STATIC_TEXT, {},
                {{}, {{DHANYA_AX_NAME, aText}}, {}});
  }

  mozilla::Span<const uint8_t> Span() const {
    return {reinterpret_cast<const uint8_t*>(mBytes.data()), mBytes.size()};
  }
};

/** What DocAccessibleParent relies on: see CefAccessibility.h. */
void CheckTree(const AxDocument& aDoc) {
  ASSERT_FALSE(aDoc.mNodes.IsEmpty());
  EXPECT_EQ(aDoc.mNodes[0].mId, 0u);
  size_t reached = 1;
  for (uint32_t i = 0; i < aDoc.mNodes.Length(); ++i) {
    const AxNode& node = aDoc.mNodes[i];
    ASSERT_TRUE(node.mSource);
    if (i) {
      EXPECT_NE(node.mId, 0u);
      EXPECT_LT(node.mParent, i) << "parents come first";
      auto index = aDoc.mIndexes.MaybeGet(node.mId);
      ASSERT_TRUE(index);
      EXPECT_EQ(*index, i) << "ids are unique";
    }
    EXPECT_FALSE(node.mGenericTypes & eDocument);
    EXPECT_FALSE(node.mType == eImageType &&
                 (node.mGenericTypes & eHyperText));
    EXPECT_TRUE(!node.IsText() || node.mChildren.IsEmpty());
    for (uint32_t c = 0; c < node.mChildren.Length(); ++c) {
      const AxNode& child = aDoc.mNodes[node.mChildren[c]];
      EXPECT_EQ(child.mParent, i);
      EXPECT_EQ(child.mIndexInParent, c);
      ++reached;
    }
  }
  EXPECT_EQ(reached, aDoc.mNodes.Length()) << "every node has one parent";
  if (aDoc.mFocus) {
    EXPECT_TRUE(aDoc.Find(aDoc.mFocus));
  }
  for (const AxPoint& point : {aDoc.mAnchor, aDoc.mCaret}) {
    if (point.mOffset >= 0) {
      const AxNode* at = point.mId ? aDoc.Find(point.mId) : &aDoc.mNodes[0];
      ASSERT_TRUE(at);
      EXPECT_LE(point.mOffset, aDoc.TextOffset(*at, UINT32_MAX));
    }
  }
  (void)aDoc.CaretRect();
}

RefPtr<AxDocument> Derive(AxModel& aModel) {
  RefPtr<AxDocument> doc = aModel.Derive(800, 600, 1);
  if (doc) {
    CheckTree(*doc);
  }
  return doc;
}

constexpr uint32_t State(int aState) { return 1u << aState; }

}  // namespace

TEST(ZenCefAccessibility, Codec)
{
  auto enable = cefhost::A11yEnable(3, true);
  DhanyaMsgHeader h;
  DhanyaReader r;
  ASSERT_TRUE(dhanya_reader_init(&r, enable.mData.Elements(),
                                 enable.mData.Length(), &h));
  EXPECT_EQ(h.type, uint32_t(DHANYA_MSG_A11Y_ENABLE));
  EXPECT_EQ(h.viewId, 3u);

  auto action = cefhost::A11yAction(3, DHANYA_A11Y_SET_SELECTION, 2, 10, 1, 11,
                                    4, u"abc"_ns, u"d\u00e9f"_ns);
  ASSERT_TRUE(dhanya_reader_init(&r, action.mData.Elements(),
                                 action.mData.Length(), &h));
  EXPECT_EQ(h.type, uint32_t(DHANYA_MSG_A11Y_ACTION));
  DhanyaA11yAction a;
  dhanya_read_struct(&r, &a, sizeof a);
  EXPECT_EQ(a.action, DHANYA_A11Y_SET_SELECTION);
  EXPECT_EQ(a.tree, 2u);
  EXPECT_EQ(a.node, 10);
  EXPECT_EQ(a.start, 1);
  EXPECT_EQ(a.endNode, 11);
  EXPECT_EQ(a.end, 4);

  uint8_t buf[DHANYA_MAX_MESSAGE];
  DhanyaWriter w;
  dhanya_writer_init(&w, buf, sizeof buf, DHANYA_MSG_A11Y_UPDATE, 3);
  DhanyaA11yUpdate u{DHANYA_A11Y_FIRST | DHANYA_A11Y_LAST};
  dhanya_write_struct(&w, &u);
  dhanya_write_bytes(&w, "xyz", 3);
  const uint32_t len = dhanya_writer_finish(&w, 1);
  cefhost::InMessage msg;
  ASSERT_TRUE(cefhost::Decode(buf, len, {}, msg));
  EXPECT_EQ(msg.mKind, cefhost::InMessage::Kind::A11yUpdate);
  EXPECT_TRUE(msg.mIsFirst);
  EXPECT_TRUE(msg.mIsLast);
  ASSERT_EQ(msg.mBytes.Length(), 3u);
  EXPECT_EQ(msg.mBytes[2], 'z');
}

TEST(ZenCefAccessibility, BuildsAPage)
{
  Stream s;
  // <h1>Title</h1><p>Some <a>link</a> text</p>, with an ignored <div> and
  // inline boxes that must not show up.
  s.Tree(1, 0, 6, {5, 2}, {5, 2});
  s.Nodes(1, 1, 9);
  s.Node(1, DHANYA_AX_ROLE_ROOT_WEB_AREA, {2, 3});
  s.Node(2, DHANYA_AX_ROLE_HEADING, {4},
         {{{DHANYA_AX_HIERARCHICAL_LEVEL, 1}}, {{DHANYA_AX_NAME, "Title"}}, {}});
  s.Text(4, "Title");
  s.Node(3, DHANYA_AX_ROLE_GENERIC_CONTAINER, {10}, {},
         State(DHANYA_AX_STATE_IGNORED));
  s.Node(10, DHANYA_AX_ROLE_PARAGRAPH, {5, 6, 8}, {}, 0, {20, 100, 200, 20});
  s.Node(5, DHANYA_AX_ROLE_STATIC_TEXT, {-1},
         {{}, {{DHANYA_AX_NAME, "Some "}}, {}}, 0, {20, 100, 50, 20});
  s.Node(-1, DHANYA_AX_ROLE_INLINE_TEXT_BOX, {},
         {{},
          {{DHANYA_AX_NAME, "Some "}},
          {{DHANYA_AX_CHARACTER_OFFSETS, {10, 20, 30, 40, 50}}}},
         0, {20, 100, 50, 20});
  s.Node(6, DHANYA_AX_ROLE_LINK, {7}, {}, State(DHANYA_AX_STATE_FOCUSABLE));
  s.Text(8, " text");
  s.Nodes(1, 0, 1);
  s.Text(7, "link");

  AxModel model;
  ASSERT_TRUE(model.Apply(s.Span()));
  RefPtr<AxDocument> doc = Derive(model);
  ASSERT_TRUE(doc);
  EXPECT_EQ(doc->mNodes.Length(), 8u) << "no ignored node, no inline box";
  EXPECT_EQ(doc->mNodes[0].mRole, roles::DOCUMENT);
  EXPECT_EQ(doc->mNodes[0].mChildren.Length(), 2u);

  const AxNode* heading = doc->Find(AxModel::MakeId(1, 2));
  ASSERT_TRUE(heading);
  EXPECT_EQ(heading->mRole, roles::HEADING);
  const AxNode* para = doc->Find(AxModel::MakeId(1, 10));
  ASSERT_TRUE(para);
  EXPECT_EQ(para->mParent, 0u) << "in the ignored node's place";
  EXPECT_EQ(para->mRect[0], 20 * 60);
  EXPECT_EQ(para->mRect[1], 100 * 60);
  EXPECT_EQ(doc->TextOffset(*para, 2), 6) << "a link is one character";
  EXPECT_EQ(doc->TextOffset(*para, 3), 11);
  EXPECT_EQ(doc->mFocus, AxModel::MakeId(1, 6));
  EXPECT_EQ(doc->mCaret.mId, para->mId);
  EXPECT_EQ(doc->mCaret.mOffset, 2);
  EXPECT_EQ(doc->CaretRect().mX, 40) << "after two characters";
  const AxNode* link = doc->Find(AxModel::MakeId(1, 6));
  EXPECT_TRUE(link->mStates & states::LINKED);
  EXPECT_TRUE(link->mStates & states::FOCUSABLE);

  // Only one node comes again; the rest stays.
  Stream update;
  update.Nodes(1, 0, 1).Text(8, " more");
  ASSERT_TRUE(model.Apply(update.Span()));
  RefPtr<AxDocument> next = Derive(model);
  ASSERT_TRUE(next);
  EXPECT_EQ(next->mIdentity, doc->mIdentity) << "still the same page";
  EXPECT_EQ(next->Find(AxModel::MakeId(1, 8))->mSource->Name(), u" more"_ns);
  EXPECT_EQ(next->Find(AxModel::MakeId(1, 2))->mSource, heading->mSource);

  // Another page.
  Stream other;
  other.Tree(2).Nodes(2, 1, 1).Node(1, DHANYA_AX_ROLE_ROOT_WEB_AREA, {});
  ASSERT_TRUE(model.Apply(other.Span()));
  RefPtr<AxDocument> second = Derive(model);
  ASSERT_TRUE(second);
  EXPECT_NE(second->mIdentity, doc->mIdentity);
  EXPECT_EQ(second->mNodes.Length(), 1u);
}

TEST(ZenCefAccessibility, FramesAndFields)
{
  Stream s;
  s.Tree(1, 0, 2, {0, 0}, {0, 0}, 1).Nodes(1, 1, 5);
  s.Node(1, DHANYA_AX_ROLE_ROOT_WEB_AREA, {2, 3});
  s.Node(2, DHANYA_AX_ROLE_TEXT_FIELD, {4},
         {{{DHANYA_AX_TEXT_SEL_START, 1}, {DHANYA_AX_TEXT_SEL_END, 99}},
          {{DHANYA_AX_HTML_TAG, "input"}, {DHANYA_AX_VALUE, "abc"}},
          {}},
         State(DHANYA_AX_STATE_EDITABLE));
  s.Node(4, DHANYA_AX_ROLE_GENERIC_CONTAINER, {5});
  s.Text(5, "abc");
  s.Node(3, DHANYA_AX_ROLE_IFRAME, {}, {{{DHANYA_AX_CHILD_TREE, 7}}, {}, {}}, 0,
         {100, 50, 200, 200});
  s.Tree(7, 1).Nodes(7, 1, 2);
  s.Node(1, DHANYA_AX_ROLE_ROOT_WEB_AREA, {2}, {}, 0, {0, 0, 200, 200});
  s.Node(2, DHANYA_AX_ROLE_BUTTON, {}, {}, 0, {5, 6, 20, 20});

  AxModel model;
  ASSERT_TRUE(model.Apply(s.Span()));
  RefPtr<AxDocument> doc = Derive(model);
  ASSERT_TRUE(doc);
  const AxNode* field = doc->Find(AxModel::MakeId(1, 2));
  ASSERT_TRUE(field);
  EXPECT_EQ(field->mRole, roles::ENTRY);
  ASSERT_EQ(field->mChildren.Length(), 1u) << "the text, not its wrapper";
  EXPECT_TRUE(doc->mNodes[field->mChildren[0]].IsText());
  EXPECT_EQ(doc->mAnchor.mId, field->mId);
  EXPECT_EQ(doc->mAnchor.mOffset, 1);
  EXPECT_EQ(doc->mCaret.mOffset, 3) << "cut to the text";

  const AxNode* button = doc->Find(AxModel::MakeId(7, 2));
  ASSERT_TRUE(button) << "the frame's tree hangs under it";
  EXPECT_EQ(button->mAbsolute.mX, 105);
  EXPECT_EQ(button->mAbsolute.mY, 56);

  // The frame scrolls, then the page around it.
  Stream scroll;
  scroll.Put(uint8_t(DHANYA_AX_SCROLL_OFFSET))
      .Put(uint32_t(7))
      .Put(int32_t(1))
      .Put(int32_t(0))
      .Put(int32_t(4));
  scroll.Put(uint8_t(DHANYA_AX_SCROLL)).Put(1.0f).Put(20.0f);
  ASSERT_TRUE(model.Apply(scroll.Span()));
  RefPtr<AxDocument> scrolled = Derive(model);
  ASSERT_TRUE(scrolled);
  EXPECT_EQ(scrolled->Find(AxModel::MakeId(7, 2))->mAbsolute.mX, 104);
  EXPECT_EQ(scrolled->Find(AxModel::MakeId(7, 2))->mAbsolute.mY, 32);
}

TEST(ZenCefAccessibility, RefusesMalformedStreams)
{
  Stream good;
  good.Tree(1).Nodes(1, 1, 2);
  good.Node(1, DHANYA_AX_ROLE_ROOT_WEB_AREA, {2});
  good.Node(2, DHANYA_AX_ROLE_SLIDER, {},
            {{}, {{DHANYA_AX_NAME, "x"}}, {{DHANYA_AX_CONTROLS_IDS, {1}}}});
  {
    AxModel model;
    EXPECT_TRUE(model.Apply(good.Span()));
  }
  // Cut anywhere but between records.
  size_t accepted = 0;
  for (size_t n = 1; n < good.mBytes.size(); ++n) {
    AxModel model;
    accepted += model.Apply(good.Span().To(n));
    Derive(model);
  }
  EXPECT_EQ(accepted, 1u) << "only the lone TREE record is complete";

  AxModel model;
  Stream unknown;
  unknown.Put(uint8_t(99));
  EXPECT_FALSE(model.Apply(unknown.Span()));
  Stream huge;  // a child count far past the end
  huge.Nodes(1, 1, 1).Put(int32_t(1)).Put(uint8_t(1)).Put(uint32_t(0));
  huge.Bounds(0, 0, 0, 1, 1).Put(uint32_t(0xFFFFFFFF));
  EXPECT_FALSE(model.Apply(huge.Span()));
}

TEST(ZenCefAccessibility, SurvivesNonsense)
{
  // Cycles, shared children, missing nodes, a frame that holds itself,
  // table parts outside tables, infinite bounds.
  Stream s;
  s.Tree(1, 0, 77, {3, -5}, {3, 1000}, 9).Nodes(1, 1, 5);
  s.Node(1, DHANYA_AX_ROLE_ROOT_WEB_AREA, {2, 2, 1, 3, 404});
  s.Node(2, DHANYA_AX_ROLE_ROW, {1, 3});
  s.Node(3, DHANYA_AX_ROLE_CELL, {2, 4}, {}, 0,
         {INFINITY, NAN, -INFINITY, 1e30f});
  s.Node(4, DHANYA_AX_ROLE_IFRAME, {}, {{{DHANYA_AX_CHILD_TREE, 1}}, {}, {}});
  s.Node(0, DHANYA_AX_ROLE_BUTTON, {});
  AxModel model;
  ASSERT_TRUE(model.Apply(s.Span()));
  RefPtr<AxDocument> doc = Derive(model);
  ASSERT_TRUE(doc);
  EXPECT_EQ(doc->mNodes.Length(), 4u);
  EXPECT_FALSE(doc->Find(AxModel::MakeId(1, 2))->mGenericTypes & eTableRow);

  // Very deep pages are cut, not recursed into.
  AxModel deep;
  Stream d;
  d.Tree(1).Nodes(1, 1, 5000);
  for (int32_t i = 1; i <= 5000; ++i) {
    d.Node(i, DHANYA_AX_ROLE_GENERIC_CONTAINER, {i + 1}, {},
           i % 2 ? State(DHANYA_AX_STATE_IGNORED) : 0);
  }
  ASSERT_TRUE(deep.Apply(d.Span()));
  RefPtr<AxDocument> cut = Derive(deep);
  ASSERT_TRUE(cut);
  EXPECT_LT(cut->mNodes.Length(), 500u);

  // Random trees, updated over and over: always a proper tree. A fixed
  // seed, so a failure repeats.
  uint32_t seed = 12345;
  auto random = [&](uint32_t aBelow) {
    seed = seed * 1103515245 + 12345;
    return (seed >> 8) % aBelow;
  };
  AxModel model2;
  for (int round = 0; round < 300; ++round) {
    Stream r;
    const uint32_t tree = 1 + random(3);
    r.Tree(tree, tree == 1 ? 0 : 1 + random(3), int32_t(random(40)),
           {int32_t(random(40)), int32_t(random(12)) - 2},
           {int32_t(random(40)), int32_t(random(12)) - 2}, random(5));
    const uint32_t count = random(20);
    r.Nodes(tree, int32_t(random(3)), count);
    for (uint32_t i = 0; i < count; ++i) {
      std::vector<int32_t> children;
      for (uint32_t c = random(6); c > 0; --c) {
        children.push_back(int32_t(random(40)) - 5);
      }
      Stream::Attrs attrs;
      attrs.mStrs.push_back(
          {DHANYA_AX_NAME, std::string(random(8), char('a' + random(20)))});
      if (!random(4)) {
        attrs.mInts.push_back({DHANYA_AX_CHILD_TREE, int32_t(random(5))});
      }
      if (!random(4)) {
        attrs.mInts.push_back(
            {DHANYA_AX_ACTIVEDESCENDANT_ID, int32_t(random(40))});
      }
      if (!random(3)) {
        attrs.mStrs.push_back({DHANYA_AX_HTML_TAG, "input"});
      }
      r.Node(int32_t(random(40)) - 5, uint8_t(random(256)), children, attrs,
             random(1u << 16));
    }
    ASSERT_TRUE(model2.Apply(r.Span()));
    Derive(model2);
  }
}
