# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

# Writes a script (AutofillContent.js, ZenVimNavigationPage.js) as a C++
# string constant.

import os


def main(output, path, name="kAutofillContentScript"):
    with open(path, encoding="ascii", errors="strict") as fh:
        text = fh.read()
    delimiter = "DHYANAJS"
    if ")" + delimiter + '"' in text:
        raise ValueError(path + " contains the raw string delimiter")
    output.write("// Generated from " + os.path.basename(path) + " by embed_script.py.\n")
    output.write("static const char " + name + "[] =\n")
    # Compilers limit the length of one literal; adjacent ones are joined.
    for start in range(0, len(text), 8000):
        output.write(
            'R"' + delimiter + "(" + text[start : start + 8000] + ")" + delimiter + '"\n'
        )
    output.write(";\n")
