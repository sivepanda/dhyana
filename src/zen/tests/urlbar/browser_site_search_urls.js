/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const {
  detectSearch,
  fillSearchUrl,
  isValidSearchUrl,
  makeSearchUrl,
  nameForHost,
  readSearchUrl,
} = ChromeUtils.importESModule("resource:///modules/ZenSiteSearchURL.sys.mjs");

function guessTemplate(url) {
  const { guess, error } = readSearchUrl(url);
  is(error, null, `${url} is an address`);
  return guess && makeSearchUrl(url, guess);
}

add_task(function test_results_pages() {
  for (const [url, expected] of [
    [
      "https://www.example.com/results?search_query=cute+cats&sp=EgIQAQ",
      "https://www.example.com/results?search_query={searchTerms}&sp=EgIQAQ",
    ],
    [
      "https://example.com/search?type=code&q=cats",
      "https://example.com/search?type=code&q={searchTerms}",
    ],
    ["https://example.com/s?k=cats", "https://example.com/s?k={searchTerms}"],
    [
      "https://example.com/search/cute%20cats",
      "https://example.com/search/{searchTerms}",
    ],
    [
      "https://example.com/#/search?q=cats&tab=all",
      "https://example.com/#/search?q={searchTerms}&tab=all",
    ],
    ["example.com/find?q=cats", "https://example.com/find?q={searchTerms}"],
    [
      "https://example.com:8443/?s=cats",
      "https://example.com:8443/?s={searchTerms}",
    ],
    // An empty results page.
    [
      "https://example.com/search?q=",
      "https://example.com/search?q={searchTerms}",
    ],
    // A parameter nobody knows, but its text has a space.
    [
      "https://example.com/a?zz=cute+cats",
      "https://example.com/a?zz={searchTerms}",
    ],
  ]) {
    is(guessTemplate(url), expected, `The query of ${url} is found`);
  }
});

add_task(function test_what_belongs_to_one_search_is_dropped() {
  is(
    guessTemplate(
      "https://example.com/search?q=cats&oq=cats&utm_source=x&page=3&gclid=1&hl=en"
    ),
    "https://example.com/search?q={searchTerms}&hl=en",
    "Copies of the text, trackers and the page number are left out"
  );
});

add_task(function test_the_user_can_choose_another_part() {
  const url = "https://example.com/en/find?a=one&b=two";
  const { parts, guess, template } = readSearchUrl(url);
  is(guess, null, "Nothing is guessed when nothing looks like a query");
  is(template, null, "And there's no template");
  Assert.deepEqual(
    parts.map(({ key, text }) => [key, text]),
    [
      ["", "en"],
      ["a", "one"],
      ["b", "two"],
    ],
    "Every part is offered"
  );
  is(
    makeSearchUrl(url, parts[2]),
    "https://example.com/en/find?a=one&b={searchTerms}",
    "The chosen part becomes the query"
  );
});

add_task(function test_placeholders() {
  for (const url of [
    "https://example.com/?q=%s",
    "https://example.com/?q={searchTerms}",
    "https://example.com/?q=%7BsearchTerms%7D",
    "example.com/?q=%s",
  ]) {
    is(
      readSearchUrl(url).template,
      "https://example.com/?q={searchTerms}",
      `${url} says where the query goes`
    );
  }
  is(
    readSearchUrl("localhost:8080/?q=%s").template,
    "https://localhost:8080/?q={searchTerms}",
    "A host with a port isn't taken for a scheme"
  );
});

add_task(function test_unsafe_addresses() {
  for (const [url, error] of [
    ["", "empty"],
    ["javascript:alert('%s')", "protocol"],
    ["javascript://example.com/%0aalert(%s)", "protocol"],
    ["data:text/html,%s", "protocol"],
    ["file:///tmp/%s", "protocol"],
    ["about:config?filter=%s", "protocol"],
    ["chrome://browser/content/%s", "protocol"],
    ["view-source:https://example.com/%s", "protocol"],
    ["ftp://example.com/%s", "protocol"],
    ["%s://example.com/", "host"],
    ["https://%s/", "host"],
    ["https://%s.example.com/", "host"],
    ["https://example.com%s/", "host"],
    ["https://example.com:%s/", "host"],
    ["https://%s@example.com/", "credentials"],
    ["https://user:secret@example.com/?q=%s", "credentials"],
    ["https://", "invalid"],
    ["two words", "invalid"],
    [`https://example.com/?q=%s&x=${"x".repeat(3000)}`, "invalid"],
  ]) {
    const reading = readSearchUrl(url);
    ok(reading.error, `"${url.slice(0, 60)}" is refused (${reading.error})`);
    if (!["%s://example.com/", "https://%s@example.com/"].includes(url)) {
      is(reading.error, error, "For the right reason");
    }
    ok(
      !isValidSearchUrl(url.replaceAll("%s", "{searchTerms}")),
      "And can't be used either"
    );
  }
  ok(
    !isValidSearchUrl("https://example.com/"),
    "Without a query there's no use"
  );
  ok(!isValidSearchUrl(null), "Not even an address");
});

add_task(function test_the_query_is_encoded() {
  const template = "https://example.com/{searchTerms}/?q={searchTerms}#x";
  is(
    fillSearchUrl(template, " a&b=c#d/../?$&%20é "),
    "https://example.com/a%26b%3Dc%23d%2F..%2F%3F%24%26%2520%C3%A9/?q=a%26b%3Dc%23d%2F..%2F%3F%24%26%2520%C3%A9#x",
    "Nothing in the query can change the rest of the address"
  );
  is(
    fillSearchUrl("https://example.com/?q={searchTerms}", "a\ud800"),
    "https://example.com/?q=a%EF%BF%BD",
    "Half a character doesn't break it"
  );
  is(
    fillSearchUrl(template, " "),
    "https://example.com/",
    "No query, the site"
  );
  Assert.throws(
    () => fillSearchUrl("javascript:{searchTerms}", "alert(1)"),
    /Not the address/,
    "An address is checked again when it's used"
  );
});

add_task(function test_names() {
  is(nameForHost("docs.example.com"), "Example");
  is(nameForHost("www.example.co.uk"), "Example");
  is(nameForHost("localhost:8080"), "Localhost");
  is(nameForHost("127.0.0.1"), "127.0.0.1");
});

add_task(function test_what_is_a_search_beyond_doubt() {
  for (const [url, template] of [
    ["https://www.example.com/search?q=cute+cats", "/search?q={searchTerms}"],
    ["https://www.example.com/?q=cats&page=3", "/?q={searchTerms}"],
    ["https://www.example.com/s?k=usb+cable", null],
    ["https://www.example.com/results?k=usb+cable", "/results?k={searchTerms}"],
    ["https://www.example.com/?s=bread", "/?s={searchTerms}"],
    ["https://www.example.com/search/cute%20cats", "/search/{searchTerms}"],
    ["https://www.example.com/post?s=bread", null],
    ["https://www.example.com/wiki/Cat", null],
    ["https://www.example.com/tags/cats", null],
    ["https://www.example.com/?p=1234", null],
    ["https://www.example.com/search?q=1234567", null],
    ["https://www.example.com/search?q=", null],
    ["https://www.example.com/go?q=https://example.org/", null],
    [`https://www.example.com/login?q=${"a1b2c3d4".repeat(5)}`, null],
    ["https://www.example.com/", null],
    ["about:config?q=cats", null],
  ]) {
    const found = detectSearch(url);
    is(
      found?.template ?? null,
      template && `https://www.example.com${template}`,
      url
    );
    if (found) {
      is(found.host, "example.com", "With its site");
    }
  }
});
