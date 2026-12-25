/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { ZenSiteSearch, parseKeywords } = ChromeUtils.importESModule(
  "resource:///modules/ZenSiteSearch.sys.mjs"
);

const FILE = PathUtils.join(PathUtils.profileDir, "zen-site-searches.json");
const TEMPLATE = "https://example.com/?q={searchTerms}";

const get = id => ZenSiteSearch.getAll().find(site => site.id == id);
const own = () => ZenSiteSearch.getAll().filter(site => !site.builtIn);

async function useFile(content) {
  await ZenSiteSearch.unload();
  if (typeof content == "string") {
    await IOUtils.writeUTF8(FILE, content);
  } else {
    await IOUtils.writeJSON(FILE, content);
  }
}

registerCleanupFunction(async () => {
  await ZenSiteSearch.unload();
  await IOUtils.remove(FILE, { ignoreAbsent: true });
});

add_task(async function test_own_sites() {
  let changes = 0;
  const observer = () => changes++;
  Services.obs.addObserver(observer, ZenSiteSearch.CHANGED_TOPIC);

  const { id } = ZenSiteSearch.save({
    name: "  Example\n<b>site</b> ",
    keywords: "@Ex, !example ex",
    searchUrl: TEMPLATE,
  });
  is(changes, 1, "Adding a site is announced");
  is(
    get(id).name,
    "Example <b>site</b>",
    "The name is kept as one line of text"
  );
  Assert.deepEqual(
    get(id).keywords,
    ["ex", "example"],
    "Shortcuts are cleaned"
  );
  is(ZenSiteSearch.match("ex", "ex")?.id, id, "The shortcut finds it");
  is(ZenSiteSearch.match("@EX", "@EX")?.id, id, "With @ and in capitals too");
  is(ZenSiteSearch.match("", "example.com")?.id, id, "And so does its address");
  is(ZenSiteSearch.getForHost("www.example.com")?.id, id, "And its host");

  await ZenSiteSearch.unload();
  is(get(id)?.searchUrl, TEMPLATE, "It's still there after a restart");

  ZenSiteSearch.save({ ...get(id), name: "Changed", keywords: "yt" });
  is(own().length, 1, "Changing it doesn't add another");
  is(get(id).name, "Changed", "The name changed");
  is(
    ZenSiteSearch.match("yt", "yt").id,
    id,
    "The user's own sites win over the built-in ones"
  );

  ZenSiteSearch.setEnabled(id, false);
  is(ZenSiteSearch.getById(id), null, "A site that is off can't be used");
  is(ZenSiteSearch.match("yt", "yt").id, "youtube", "And frees its shortcut");
  await ZenSiteSearch.unload();
  ok(!get(id).enabled, "It stays off");

  ZenSiteSearch.remove(id);
  await ZenSiteSearch.unload();
  is(own().length, 0, "Removing it is for good");
  Services.obs.removeObserver(observer, ZenSiteSearch.CHANGED_TOPIC);
});

add_task(async function test_built_in_sites() {
  const original = get("youtube");
  ok(original.builtIn && !original.modified, "A built-in site, as it came");
  ZenSiteSearch.save({ ...original, keywords: "tube" });
  ZenSiteSearch.setEnabled("youtube", false);
  ZenSiteSearch.setEnabled("github", false);
  await ZenSiteSearch.unload();
  ok(get("youtube").modified, "It's known to be changed");
  Assert.deepEqual(get("youtube").keywords, ["tube"], "And has the change");
  is(get("youtube").name, original.name, "And the rest as it was");

  const { builtIn } = await IOUtils.readJSON(FILE);
  Assert.deepEqual(
    builtIn.youtube,
    { keywords: ["tube"], enabled: false },
    "Only what differs is stored, the rest can still be updated"
  );

  ZenSiteSearch.reset("youtube");
  Assert.deepEqual(get("youtube").keywords, original.keywords, "Reset works");
  ok(!get("youtube").enabled, "And leaves it off");
  ok(!get("youtube").modified, "But not changed");

  ZenSiteSearch.save({
    name: "Own",
    keywords: "own",
    searchUrl: TEMPLATE,
  });
  ZenSiteSearch.resetAll();
  ok(get("youtube").enabled && get("github").enabled, "All are back on");
  is(own().length, 1, "The user's own sites stay");
  ZenSiteSearch.remove(own()[0].id);
});

add_task(function test_what_cannot_be_saved() {
  for (const searchUrl of [
    "javascript:alert(1)//{searchTerms}",
    "data:text/html,{searchTerms}",
    "file:///{searchTerms}",
    "https://{searchTerms}.example.com/",
    "https://example.com/",
    undefined,
  ]) {
    Assert.throws(
      () => ZenSiteSearch.save({ name: "Bad", keywords: "bad", searchUrl }),
      /Not a site search/,
      `${searchUrl} is refused`
    );
  }
  Assert.throws(
    () => ZenSiteSearch.save({ name: " ", keywords: "", searchUrl: TEMPLATE }),
    /Not a site search/,
    "So is a site without a name"
  );
  Assert.throws(
    () =>
      ZenSiteSearch.save({
        id: "nope",
        name: "a",
        keywords: "",
        searchUrl: TEMPLATE,
      }),
    /No such/,
    "And one that doesn't exist"
  );
  is(own().length, 0, "Nothing was saved");
  is(parseKeywords("a/b").invalid, "a/b", "An address is no shortcut");
  is(parseKeywords("c++ c#").invalid, null, "Languages can be");
});

add_task(async function test_broken_file() {
  await useFile("{ this isn't JSON");
  is(own().length, 0, "A broken file has no sites");
  is(ZenSiteSearch.match("yt", "yt")?.id, "youtube", "The built-in ones work");
  const { id } = ZenSiteSearch.save({
    name: "After",
    keywords: "after",
    searchUrl: TEMPLATE,
  });
  await ZenSiteSearch.unload();
  ok(get(id), "And new ones can be saved");
  const backup = (await IOUtils.getChildren(PathUtils.profileDir)).find(path =>
    PathUtils.filename(path).startsWith("zen-site-searches.json.corrupt")
  );
  ok(backup, "The broken file is kept");
  await IOUtils.remove(backup);

  for (const content of ["[]", "null", '"x"', '{"custom":{},"builtIn":[1]}']) {
    await useFile(content);
    is(own().length, 0, `${content} has no sites`);
    ok(get("youtube").enabled, "The built-in ones are as they came");
  }
});

add_task(async function test_file_with_bad_entries() {
  const good = { id: "custom-1", name: "Good", searchUrl: TEMPLATE };
  await useFile({
    version: 1,
    custom: [
      null,
      7,
      { ...good, id: "youtube" },
      { ...good, id: "custom-2", searchUrl: "javascript:{searchTerms}" },
      { ...good, id: "custom-3", searchUrl: "https://{searchTerms}/" },
      { ...good, id: "custom-4", name: {} },
      { ...good, keywords: ["ok", 5, "a/b", "@Two"] },
      { ...good, name: "Twice" },
    ],
    builtIn: {
      youtube: { searchUrl: "data:text/html,{searchTerms}", name: "Mine" },
      github: "broken",
      nothing: { enabled: false },
    },
  });
  Assert.deepEqual(
    own().map(({ id, name, keywords }) => ({ id, name, keywords })),
    [{ id: "custom-1", name: "Good", keywords: ["ok", "two"] }],
    "Only what can be used is"
  );
  is(get("youtube").name, "Mine", "A good change of a built-in site counts");
  ok(
    get("youtube").searchUrl.startsWith("https://www.youtube.com/"),
    "A bad one doesn't"
  );
  ok(get("github").enabled, "And nonsense changes nothing");
  await useFile({});
});
