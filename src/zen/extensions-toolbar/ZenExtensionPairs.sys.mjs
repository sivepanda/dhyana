/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Add-ons and Chrome extensions that are the same one, or its counterpart, by
 * the same publisher: the add-on's id on addons.mozilla.org and the id in the
 * Chrome Web Store. Each pair was checked against both stores' public pages on
 * 2026-12-24; leave out what can't be checked. Being in here only changes how
 * the two are shown: as one button.
 */
export const KNOWN_PAIRS = new Map([
  // uBlock Origin, uBlock Origin Lite
  ["uBlock0@raymondhill.net", "ddkjiahejlhfcafbddmgiahcphecmpfh"],
  // Bitwarden Password Manager
  [
    "{446900e4-71c2-419f-a6a7-df9c091e268b}",
    "nngceckbapebfimnlniiiahkandclblb",
  ],
  // Dark Reader
  ["addon@darkreader.org", "eimadpbcbfnmbkopoojfekhnkhdbieeh"],
  // 1Password
  [
    "{d634138d-c276-4fc8-924b-40a0ea21d284}",
    "aeblfdkhhhdcdjpifhhbdiojplfjncoa",
  ],
  // Proton Pass
  [
    "78272b6fa58f4a1abaac99321d503a20@proton.me",
    "ghmbeldphafepmbegfdlkpapadhbakde",
  ],
  // React Developer Tools
  ["@react-devtools", "fmkadmapgofadopljbjfkapdkoienihi"],
  // Vimium
  [
    "{d7742d87-e61d-4b78-b8a1-b469842139fa}",
    "dbepggeogbaibhgnhhndojpepiihcmeb",
  ],
  // SponsorBlock
  ["sponsorBlocker@ajay.app", "mnjggcdmjocbbbhaepdhchncahnbgone"],
  // Return YouTube Dislike
  [
    "{762f9885-5a13-4abd-9c77-433dcd38b8fd}",
    "gebbhagfogifgggkldgodflihgfeippi",
  ],
  // Violentmonkey
  [
    "{aecec67f-0d10-4fa7-b7c7-609a2db280cf}",
    "jinjaccalgkegednnccohejagnlnfdag",
  ],
  // Tampermonkey
  ["firefox@tampermonkey.net", "dhdgffkkebhmkfjojejmpbldmpobfkfo"],
  // Vue.js devtools
  [
    "{5caff8cc-3d2e-4110-a88a-003cc85b3858}",
    "nhdogjmejiglipccpnnnanhbledajbpd",
  ],
  // LanguageTool
  [
    "languagetool-webextension@languagetool.org",
    "oldceeleldhonbafppcapldpdifcinji",
  ],
  // Grammarly
  [
    "87677a2c52b84ad3a151a4a72f5bd3c4@jetpack",
    "kbfnbcaeplbcioakkpcpgfkobkghlhen",
  ],
  // KeePassXC-Browser
  ["keepassxc-browser@keepassxc.org", "oboonakemofpalcgghocfoadofidjkkk"],
  // Privacy Badger
  ["jid1-MnnxcxisBPnSXQ@jetpack", "pkehgijcmpdhfbdbbnkijodmdjhbjlgp"],
  // Ghostery
  ["firefox@ghostery.com", "mlomiejdfkolichcflejclcbmpeaniij"],
  // AdGuard AdBlocker
  ["adguardadblocker@adguard.com", "bgnkhhnnamicmpeenaelnjfhikgbkllg"],
  // DuckDuckGo Search & Tracker Protection
  ["jid1-ZAdIEUB7XOzOJw@jetpack", "bkdgflcldnnnapblkhphbgpggdiikppg"],
  // LastPass Password Manager
  ["support@lastpass.com", "hdokiejnpimakedhajhdlcegeplioahd"],
  // Dashlane Password Manager
  ["jetpack-extension@dashlane.com", "fdjamakpfbbddfjaooikfcpapjohcfmg"],
  // Stylus
  [
    "{c102b0e7-893d-444f-917c-fc530de507c9}",
    "clngdbkpkpeebahjckkjfobafhncgmne",
  ],
  // Refined GitHub
  [
    "{a4c4eda4-fb84-4a84-b4a1-f7c1cbf2a1ad}",
    "hlepfoohegkhhmjieoechaddaejaokhf",
  ],
  // Wappalyzer
  ["wappalyzer@crunchlabz.com", "gppongmhjkpfnbhagpmjfkannfbllamg"],
  // Raindrop.io
  [
    "jid0-adyhmvsP91nUO8pRv0Mn2VKeB84@jetpack",
    "ldgfbffkinooeloadekpmfoklnobpien",
  ],
  // floccus
  ["floccus@handmadeideas.org", "fnaicdffflnofjppbagibeoednhnbjhg"],
  // NordPass Password Manager & Digital Vault
  ["nordpassStandalone@nordsecurity.com", "eiaeiblijfjekdanodkjadfinkhbfgcd"],
  // Proton VPN
  ["vpn@proton.ch", "jplgfhpmjnbigmhklmmbgecoobifkmpa"],
  // Decentraleyes
  ["jid1-BoFifL9Vbdl2zQ@jetpack", "ldpochfccmkkmhdbclfhpagapcfdljkj"],
  // SingleFile
  [
    "{531906d3-e22f-4a6c-a102-8057b88a1a63}",
    "mpiodijhokgodhhofbcjdecpffjipkle",
  ],
  // Enhancer for YouTube
  [
    "enhancerforyoutube@maximerf.addons.mozilla.org",
    "ponfpcnoihfmfllpaingbgckeeldkhle",
  ],
  // Tabliss
  ["extension@tabliss.io", "hipekcciheckooncpjeljhnekcoolahp"],
  // Momentum
  ["momentum@momentumdash.com", "laookkfknpbbblfpciffpaejjkokdgca"],
  // Okta Browser Plugin
  ["plugin@okta.com", "glnpjglilkicbckjpbgcfkogebgllemb"],
  // MetaMask
  ["webextension@metamask.io", "nkbihfbeogaeaoehlefnkodbefgpgknn"],
  // axe DevTools
  ["@axe-firefox-devtools", "lhdoppojpmngadmnindnejefpokejbdd"],
  // PayPal Honey
  ["jid1-93CWPmRbVPjRQA@jetpack", "bmnlcjabgnpnenekpadlanbbkooimhnj"],
  // Buster
  [
    "{e58d3966-3d76-4cd9-8552-1582fbc800c1}",
    "mpbjkejclgfgadiemmefgebjfooflfhl",
  ],
  // Consent-O-Matic
  ["gdpr@cavi.au.dk", "mdjildafknihdffpkfmmpnpoiajfjnjd"],
  // I don't care about cookies
  ["jid1-KKzOGWgsW3Ao4Q@jetpack", "fihnjjcciajhdojfnbdddfaoknhalnja"],
  // I still don't care about cookies
  ["idcac-pub@guus.ninja", "edibdbjcniadpccecjdfdjjppcpchdlm"],
  // Vimium C
  ["vimium-c@gdh1995.cn", "hfjbmagddngcpeloejdejnfgbamkjaeg"],
  // Surfingkeys
  [
    "{a8332c60-5b6d-41ee-bfc8-e9bb331d34ad}",
    "gfbliohnnapiefjpjlpjnehglfpaknnc",
  ],
  // Redux DevTools
  ["extension@redux.devtools", "lmhkpmbekcpmknklioeibfkpmmfibljd"],
  // Hoppscotch Extension for Firefox
  ["postwoman-firefox@postwoman.io", "amknoiejhlmhancpahfcfcfhllgkpbld"],
  // Karakeep
  ["addon@karakeep.app", "kgcjekpmcjjogibpjebkhaanilehneje"],
]);
