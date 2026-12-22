# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

# Writes AutofillContent.js as a C++ string constant.


def main(output, path):
    with open(path, encoding="ascii", errors="strict") as fh:
        text = fh.read()
    delimiter = "DHANYAJS"
    if ")" + delimiter + '"' in text:
        raise ValueError(path + " contains the raw string delimiter")
    output.write("// Generated from AutofillContent.js by embed_script.py.\n")
    output.write("static const char kAutofillContentScript[] =\n")
    # Compilers limit the length of one literal; adjacent ones are joined.
    for start in range(0, len(text), 8000):
        output.write(
            'R"' + delimiter + "(" + text[start : start + 8000] + ")" + delimiter + '"\n'
        )
    output.write(";\n")
