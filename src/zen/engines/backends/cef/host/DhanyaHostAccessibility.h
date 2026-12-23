/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/*
 * The accessibility stream: what the bytes inside A11Y_UPDATE messages mean
 * (HOST_PROTOCOL.md, "Accessibility"). Included by both sides, so nothing
 * from Mozilla or CEF here. The names are the ones CEF reports (Chromium's
 * ui/accessibility/ax_enum_util.cc); only their numbers go over the socket.
 * Append to the lists, never reorder them.
 *
 * A stream is a sequence of records, each a DhanyaAxRecord byte and then
 * (little-endian, packed; str = u32 length + UTF-8):
 *
 *   TREE     u32 tree, u32 parentTree, u32 focusedTree, u8 loaded, i32 focusId,
 *            i32 anchorId, i32 anchorOffset, i32 focusNodeId, i32 focusOffset,
 *            str url, str title, str mimeType
 *   NODES    u32 tree, i32 clearId, i32 rootId, u32 count, then the nodes:
 *              i32 id, u8 role, u32 states (1 << DHANYA_AX_STATE_*),
 *              bounds, u32 childCount, i32 children[],
 *              u8 attrCount, attributes: u8 key, then by key range
 *                < 0x60 i32, < 0xB0 str, < 0xD0 f32, else u32 count + i32[]
 *   LOCATION u32 tree, i32 id, bounds
 *   EVENT    u32 tree, u8 DHANYA_AX_EVENT_*, i32 id
 *   SCROLL   f32 x, f32 y: the top document's scroll offset, device px
 *   SCROLL_OFFSET u32 tree, i32 id, i32 x, i32 y: a scroller's new offset
 *
 *   bounds = i32 container, f32 x, y, width, height, u8 hasTransform,
 *            [f32 a, b, c, d, e, f: x' = a*x + c*y + e, y' = b*x + d*y + f]
 *
 * Tree numbers are the host's own (never 0, never reused in a view). Node
 * ids are Blink's: positive ones are DOM node ids. 0 means "no node".
 */

#ifndef DhanyaHostAccessibility_h
#define DhanyaHostAccessibility_h

#include <stdint.h>

/* Limits. The host cuts to them; Gecko refuses streams that break them. */
#define DHANYA_AX_MAX_STREAM (48u * 1024 * 1024)
#define DHANYA_AX_MAX_STRING (1u * 1024 * 1024)
#define DHANYA_AX_MAX_NODES 200000u /* per tree */
#define DHANYA_AX_MAX_TREES 256u

enum DhanyaAxRecord {
  DHANYA_AX_TREE = 1,
  DHANYA_AX_NODES = 2,
  DHANYA_AX_LOCATION = 3,
  DHANYA_AX_EVENT = 4,
  DHANYA_AX_SCROLL = 5,
  DHANYA_AX_SCROLL_OFFSET = 6,
};

#define DHANYA_AX_FIRST_STRING 0x60
#define DHANYA_AX_FIRST_FLOAT 0xB0
#define DHANYA_AX_FIRST_LIST 0xD0

#define DHANYA_AX_ROLES(X) \
  X(NONE, "none") \
  X(ABBR, "abbr") \
  X(ALERT_DIALOG, "alertDialog") \
  X(ALERT, "alert") \
  X(APPLICATION, "application") \
  X(ARTICLE, "article") \
  X(AUDIO, "audio") \
  X(BANNER, "banner") \
  X(BLOCKQUOTE, "blockquote") \
  X(BUTTON, "button") \
  X(CANVAS, "canvas") \
  X(CAPTION, "caption") \
  X(CARET, "caret") \
  X(CELL, "cell") \
  X(CHECK_BOX, "checkBox") \
  X(CLIENT, "client") \
  X(CODE, "code") \
  X(COLOR_WELL, "colorWell") \
  X(COLUMN_HEADER, "columnHeader") \
  X(COLUMN, "column") \
  X(COMBO_BOX_GROUPING, "comboBoxGrouping") \
  X(COMBO_BOX_MENU_BUTTON, "comboBoxMenuButton") \
  X(COMBO_BOX_SELECT, "comboBoxSelect") \
  X(COMMENT, "comment") \
  X(COMPLEMENTARY, "complementary") \
  X(CONTENT_DELETION, "contentDeletion") \
  X(CONTENT_INSERTION, "contentInsertion") \
  X(CONTENT_INFO, "contentInfo") \
  X(DATE, "date") \
  X(DATE_TIME, "dateTime") \
  X(DEFINITION, "definition") \
  X(DESCRIPTION_LIST, "descriptionList") \
  X(DESCRIPTION_LIST_TERM_DEPRECATED, "descriptionListTermDeprecated") \
  X(DESCRIPTION_LIST_DETAILS_DEPRECATED, "descriptionListDetailsDeprecated") \
  X(DESKTOP, "desktop") \
  X(DETAILS, "details") \
  X(DIALOG, "dialog") \
  X(DIRECTORY_DEPRECATED, "directoryDeprecated") \
  X(DISCLOSURE_TRIANGLE, "disclosureTriangle") \
  X(DISCLOSURE_TRIANGLE_GROUPED, "disclosureTriangleGrouped") \
  X(DOC_ABSTRACT, "docAbstract") \
  X(DOC_ACKNOWLEDGMENTS, "docAcknowledgments") \
  X(DOC_AFTERWORD, "docAfterword") \
  X(DOC_APPENDIX, "docAppendix") \
  X(DOC_BACK_LINK, "docBackLink") \
  X(DOC_BIBLIO_ENTRY, "docBiblioEntry") \
  X(DOC_BIBLIOGRAPHY, "docBibliography") \
  X(DOC_BIBLIO_REF, "docBiblioRef") \
  X(DOC_CHAPTER, "docChapter") \
  X(DOC_COLOPHON, "docColophon") \
  X(DOC_CONCLUSION, "docConclusion") \
  X(DOC_COVER, "docCover") \
  X(DOC_CREDIT, "docCredit") \
  X(DOC_CREDITS, "docCredits") \
  X(DOC_DEDICATION, "docDedication") \
  X(DOC_ENDNOTE, "docEndnote") \
  X(DOC_ENDNOTES, "docEndnotes") \
  X(DOC_EPIGRAPH, "docEpigraph") \
  X(DOC_EPILOGUE, "docEpilogue") \
  X(DOC_ERRATA, "docErrata") \
  X(DOC_EXAMPLE, "docExample") \
  X(DOC_FOOTNOTE, "docFootnote") \
  X(DOC_FOREWORD, "docForeword") \
  X(DOC_GLOSSARY, "docGlossary") \
  X(DOC_GLOSSREF, "docGlossref") \
  X(DOC_INDEX, "docIndex") \
  X(DOC_INTRODUCTION, "docIntroduction") \
  X(DOC_NOTE_REF, "docNoteRef") \
  X(DOC_NOTICE, "docNotice") \
  X(DOC_PAGE_BREAK, "docPageBreak") \
  X(DOC_PAGE_FOOTER, "docPageFooter") \
  X(DOC_PAGE_HEADER, "docPageHeader") \
  X(DOC_PAGE_LIST, "docPageList") \
  X(DOC_PART, "docPart") \
  X(DOC_PREFACE, "docPreface") \
  X(DOC_PROLOGUE, "docPrologue") \
  X(DOC_PULLQUOTE, "docPullquote") \
  X(DOC_QNA, "docQna") \
  X(DOC_SUBTITLE, "docSubtitle") \
  X(DOC_TIP, "docTip") \
  X(DOC_TOC, "docToc") \
  X(DOCUMENT, "document") \
  X(EMBEDDED_OBJECT, "embeddedObject") \
  X(EMPHASIS, "emphasis") \
  X(FEED, "feed") \
  X(FIGCAPTION, "figcaption") \
  X(FIGURE, "figure") \
  X(FOOTER, "footer") \
  X(FORM, "form") \
  X(GENERIC_CONTAINER, "genericContainer") \
  X(GRAPHICS_DOCUMENT, "graphicsDocument") \
  X(GRAPHICS_OBJECT, "graphicsObject") \
  X(GRAPHICS_SYMBOL, "graphicsSymbol") \
  X(GRID, "grid") \
  X(GRID_CELL, "gridCell") \
  X(GROUP, "group") \
  X(HEADER, "header") \
  X(HEADING, "heading") \
  X(IFRAME, "iframe") \
  X(IFRAME_PRESENTATIONAL, "iframePresentational") \
  X(IMAGE, "image") \
  X(IME_CANDIDATE, "imeCandidate") \
  X(INLINE_TEXT_BOX, "inlineTextBox") \
  X(INPUT_TIME, "inputTime") \
  X(KEYBOARD, "keyboard") \
  X(LABEL_TEXT, "labelText") \
  X(LAYOUT_TABLE, "layoutTable") \
  X(LAYOUT_TABLE_CELL, "layoutTableCell") \
  X(LAYOUT_TABLE_ROW, "layoutTableRow") \
  X(LEGEND, "legend") \
  X(LINE_BREAK, "lineBreak") \
  X(LINK, "link") \
  X(LIST, "list") \
  X(LIST_BOX_OPTION, "listBoxOption") \
  X(LIST_BOX, "listBox") \
  X(LIST_GRID, "listGrid") \
  X(LIST_ITEM, "listItem") \
  X(LIST_MARKER, "listMarker") \
  X(LOG, "log") \
  X(MAIN, "main") \
  X(MARK, "mark") \
  X(MARQUEE, "marquee") \
  X(MATH, "math") \
  X(MATHML_FRACTION, "mathMLFraction") \
  X(MATHML_IDENTIFIER, "mathMLIdentifier") \
  X(MATHML_MATH, "mathMLMath") \
  X(MATHML_MULTISCRIPTS, "mathMLMultiscripts") \
  X(MATHML_NONE_SCRIPT, "mathMLNoneScript") \
  X(MATHML_NUMBER, "mathMLNumber") \
  X(MATHML_OPERATOR, "mathMLOperator") \
  X(MATHML_OVER, "mathMLOver") \
  X(MATHML_PRESCRIPT_DELIMITER, "mathMLPrescriptDelimiter") \
  X(MATHML_ROOT, "mathMLRoot") \
  X(MATHML_ROW, "mathMLRow") \
  X(MATHML_SQUARE_ROOT, "mathMLSquareRoot") \
  X(MATHML_STRING_LITERAL, "mathMLStringLiteral") \
  X(MATHML_SUB, "mathMLSub") \
  X(MATHML_SUB_SUP, "mathMLSubSup") \
  X(MATHML_SUP, "mathMLSup") \
  X(MATHML_TABLE, "mathMLTable") \
  X(MATHML_TABLE_CELL, "mathMLTableCell") \
  X(MATHML_TABLE_ROW, "mathMLTableRow") \
  X(MATHML_TEXT, "mathMLText") \
  X(MATHML_UNDER, "mathMLUnder") \
  X(MATHML_UNDER_OVER, "mathMLUnderOver") \
  X(MENU, "menu") \
  X(MENU_BAR, "menuBar") \
  X(MENU_ITEM, "menuItem") \
  X(MENU_ITEM_CHECK_BOX, "menuItemCheckBox") \
  X(MENU_ITEM_RADIO, "menuItemRadio") \
  X(MENU_ITEM_SEPARATOR, "menuItemSeparator") \
  X(MENU_LIST_OPTION, "menuListOption") \
  X(MENU_LIST_POPUP, "menuListPopup") \
  X(METER, "meter") \
  X(NAVIGATION, "navigation") \
  X(NOTE, "note") \
  X(PANE, "pane") \
  X(PARAGRAPH, "paragraph") \
  X(PDF_ACTIONABLE_HIGHLIGHT, "pdfActionableHighlight") \
  X(PDF_ROOT, "pdfRoot") \
  X(PLUGIN_OBJECT, "pluginObject") \
  X(POP_UP_BUTTON, "popUpButton") \
  X(PORTAL, "portal") \
  X(PRE_DEPRECATED, "preDeprecated") \
  X(PROGRESS_INDICATOR, "progressIndicator") \
  X(RADIO_BUTTON, "radioButton") \
  X(RADIO_GROUP, "radioGroup") \
  X(REGION, "region") \
  X(ROOT_WEB_AREA, "rootWebArea") \
  X(ROW, "row") \
  X(ROW_GROUP, "rowGroup") \
  X(ROW_HEADER, "rowHeader") \
  X(RUBY, "ruby") \
  X(RUBY_ANNOTATION, "rubyAnnotation") \
  X(SECTION, "section") \
  X(SECTION_FOOTER, "sectionFooter") \
  X(SECTION_HEADER, "sectionHeader") \
  X(SECTION_WITHOUT_NAME, "sectionWithoutName") \
  X(STRONG, "strong") \
  X(SUBSCRIPT, "subscript") \
  X(SUGGESTION, "suggestion") \
  X(SUPERSCRIPT, "superscript") \
  X(SVG_ROOT, "svgRoot") \
  X(SCROLL_BAR, "scrollBar") \
  X(SCROLL_VIEW, "scrollView") \
  X(SEARCH, "search") \
  X(SEARCH_BOX, "searchBox") \
  X(SLIDER, "slider") \
  X(SPIN_BUTTON, "spinButton") \
  X(SPLITTER, "splitter") \
  X(STATIC_TEXT, "staticText") \
  X(STATUS, "status") \
  X(SWITCH, "switch") \
  X(TAB_LIST, "tabList") \
  X(TAB_PANEL, "tabPanel") \
  X(TAB, "tab") \
  X(TABLE, "table") \
  X(TABLE_HEADER_CONTAINER, "tableHeaderContainer") \
  X(TERM, "term") \
  X(TEXT_FIELD, "textField") \
  X(TEXT_FIELD_WITH_COMBO_BOX, "textFieldWithComboBox") \
  X(TIME, "time") \
  X(TIMER, "timer") \
  X(TITLE_BAR, "titleBar") \
  X(TOGGLE_BUTTON, "toggleButton") \
  X(TOOLBAR, "toolbar") \
  X(TREE_GRID, "treeGrid") \
  X(TREE_ITEM, "treeItem") \
  X(TREE, "tree") \
  X(UNKNOWN, "unknown") \
  X(TOOLTIP, "tooltip") \
  X(VIDEO, "video") \
  X(WEB_VIEW, "webView") \
  X(WINDOW, "window")

#define DHANYA_AX_STATES(X) \
  X(COLLAPSED, "collapsed") \
  X(DEFAULT, "default") \
  X(EDITABLE, "editable") \
  X(EXPANDED, "expanded") \
  X(FOCUSABLE, "focusable") \
  X(HORIZONTAL, "horizontal") \
  X(IGNORED, "ignored") \
  X(INVISIBLE, "invisible") \
  X(LINKED, "linked") \
  X(MULTILINE, "multiline") \
  X(MULTISELECTABLE, "multiselectable") \
  X(PROTECTED, "protected") \
  X(REQUIRED, "required") \
  X(RICHLY_EDITABLE, "richlyEditable") \
  X(VERTICAL, "vertical") \
  X(VISITED, "visited")

#define DHANYA_AX_EVENTS(X) \
  X(FOCUS, "focus") \
  X(ALERT, "alert") \
  X(LIVE_REGION_CHANGED, "liveRegionChanged") \
  X(LOAD_COMPLETE, "loadComplete") \
  X(DOCUMENT_SELECTION_CHANGED, "documentSelectionChanged") \
  X(SCROLLED_TO_ANCHOR, "scrolledToAnchor")

/* Integers and booleans. Enumerated ones are the 1-based place of the
 * value in DHANYA_AX_VALUES_* below. childTree is a tree number. */
#define DHANYA_AX_INTS(X) \
  X(SCROLL_X, "scrollX") \
  X(SCROLL_Y, "scrollY") \
  X(HAS_POPUP, "haspopup") \
  X(RESTRICTION, "restriction") \
  X(CHECKED_STATE, "checkedState") \
  X(INVALID_STATE, "invalidState") \
  X(ARIA_CURRENT_STATE, "ariaCurrentState") \
  X(HIERARCHICAL_LEVEL, "hierarchicalLevel") \
  X(SET_SIZE, "setSize") \
  X(POS_IN_SET, "posInSet") \
  X(NAME_FROM, "nameFrom") \
  X(DESCRIPTION_FROM, "descriptionFrom") \
  X(DEFAULT_ACTION_VERB, "defaultActionVerb") \
  X(ACTIVEDESCENDANT_ID, "activedescendantId") \
  X(TABLE_ROW_COUNT, "tableRowCount") \
  X(TABLE_COLUMN_COUNT, "tableColumnCount") \
  X(TABLE_CELL_COLUMN_INDEX, "tableCellColumnIndex") \
  X(TABLE_CELL_COLUMN_SPAN, "tableCellColumnSpan") \
  X(TABLE_CELL_ROW_INDEX, "tableCellRowIndex") \
  X(TABLE_CELL_ROW_SPAN, "tableCellRowSpan") \
  X(PREVIOUS_ON_LINE_ID, "previousOnLineId") \
  X(NEXT_ON_LINE_ID, "nextOnLineId") \
  X(TEXT_DIRECTION, "textDirection") \
  X(TEXT_SEL_START, "textSelStart") \
  X(TEXT_SEL_END, "textSelEnd") \
  X(BUSY, "busy") \
  X(MODAL, "modal") \
  X(SELECTED, "selected") \
  X(CLICKABLE, "clickable") \
  X(CLIPS_CHILDREN, "clipsChildren") \
  X(NON_ATOMIC_TEXT_FIELD_ROOT, "nonAtomicTextFieldRoot") \
  X(LIVE_ATOMIC, "liveAtomic") \
  X(IS_LINE_BREAKING_OBJECT, "isLineBreakingObject") \
  X(SCROLLABLE, "scrollable") \
  X(CHILD_TREE, "childTree")

#define DHANYA_AX_STRINGS(X) \
  X(NAME, "name") \
  X(DESCRIPTION, "description") \
  X(VALUE, "value") \
  X(URL, "url") \
  X(ROLE, "role") \
  X(ROLE_DESCRIPTION, "roleDescription") \
  X(HTML_TAG, "htmlTag") \
  X(HTML_ID, "htmlId") \
  X(CLASS_NAME, "className") \
  X(INPUT_TYPE, "inputType") \
  X(PLACEHOLDER, "placeholder") \
  X(LANGUAGE, "language") \
  X(LIVE_STATUS, "liveStatus") \
  X(LIVE_RELEVANT, "liveRelevant") \
  X(ARIA_VALUE_TEXT, "ariaValueText") \
  X(DISPLAY, "display") \
  X(KEY_SHORTCUTS, "keyShortcuts") \
  X(ACCESS_KEY, "accessKey") \
  X(TOOLTIP, "tooltip") \
  X(AUTO_COMPLETE, "autoComplete")

#define DHANYA_AX_FLOATS(X) \
  X(VALUE_FOR_RANGE, "valueForRange") \
  X(MIN_VALUE_FOR_RANGE, "minValueForRange") \
  X(MAX_VALUE_FOR_RANGE, "maxValueForRange") \
  X(STEP_VALUE_FOR_RANGE, "stepValueForRange")

#define DHANYA_AX_LISTS(X) \
  X(CHARACTER_OFFSETS, "characterOffsets") \
  X(LABELLEDBY_IDS, "labelledbyIds") \
  X(DESCRIBEDBY_IDS, "describedbyIds") \
  X(CONTROLS_IDS, "controlsIds") \
  X(DETAILS_IDS, "detailsIds") \
  X(FLOWTO_IDS, "flowtoIds") \
  X(ERROR_MESSAGE_IDS, "errorMessageIds")

/* CEF gives these as words. */
#define DHANYA_AX_VALUES_CHECKED "false,true,mixed"
#define DHANYA_AX_VALUES_RESTRICTION "readOnly,disabled"
#define DHANYA_AX_VALUES_INVALID "false,true"
#define DHANYA_AX_VALUES_CURRENT "false,true,page,step,location,date,time"
#define DHANYA_AX_VALUES_ACTION \
  "activate,check,click,clickAncestor,jump,open,press,select,uncheck"
#define DHANYA_AX_VALUES_DIRECTION "ltr,rtl,ttb,btt"
#define DHANYA_AX_VALUES_NAME_FROM \
  "attribute,attributeExplicitlyEmpty,caption,contents,cssAltText," \
  "interestFor,placeholder,prohibited,prohibitedAndRedundant,relatedElement," \
  "title,popoverTarget,value"

#define DHANYA_AX_ENUM(name, str) DHANYA_AX_ROLE_##name,
enum DhanyaAxRole { DHANYA_AX_ROLES(DHANYA_AX_ENUM) DHANYA_AX_ROLE_COUNT };
#undef DHANYA_AX_ENUM
#define DHANYA_AX_ENUM(name, str) DHANYA_AX_STATE_##name,
enum DhanyaAxState { DHANYA_AX_STATES(DHANYA_AX_ENUM) DHANYA_AX_STATE_COUNT };
#undef DHANYA_AX_ENUM
#define DHANYA_AX_ENUM(name, str) DHANYA_AX_EVENT_##name,
enum DhanyaAxEvent {
  DHANYA_AX_EVENT_NONE,
  DHANYA_AX_EVENTS(DHANYA_AX_ENUM) DHANYA_AX_EVENT_COUNT
};
#undef DHANYA_AX_ENUM
#define DHANYA_AX_ENUM(name, str) DHANYA_AX_##name,
enum DhanyaAxAttribute {
  DHANYA_AX_ATTR_NONE,
  DHANYA_AX_INTS(DHANYA_AX_ENUM) DHANYA_AX_INT_END,
  DHANYA_AX_STRING_BEFORE_FIRST = DHANYA_AX_FIRST_STRING - 1,
  DHANYA_AX_STRINGS(DHANYA_AX_ENUM) DHANYA_AX_STRING_END,
  DHANYA_AX_FLOAT_BEFORE_FIRST = DHANYA_AX_FIRST_FLOAT - 1,
  DHANYA_AX_FLOATS(DHANYA_AX_ENUM) DHANYA_AX_FLOAT_END,
  DHANYA_AX_LIST_BEFORE_FIRST = DHANYA_AX_FIRST_LIST - 1,
  DHANYA_AX_LISTS(DHANYA_AX_ENUM) DHANYA_AX_LIST_END
};
#undef DHANYA_AX_ENUM

#ifdef __cplusplus
static_assert(DHANYA_AX_ROLE_COUNT <= 256 && DHANYA_AX_STATE_COUNT <= 32 &&
                  DHANYA_AX_INT_END <= DHANYA_AX_FIRST_STRING &&
                  DHANYA_AX_STRING_END <= DHANYA_AX_FIRST_FLOAT &&
                  DHANYA_AX_FLOAT_END <= DHANYA_AX_FIRST_LIST &&
                  DHANYA_AX_LIST_END <= 256,
              "accessibility numbers fit their fields");
#endif

#endif
