# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

"""Packs extension/ as four signed CRX3 files, for DhyanaCefHostTest.cpp:

    python3 pack_extension.py ../../../../../tests/engine_tabs_blink > TestExtension.h

The folder gets the files, and their id, for browser_blink_extensions.js.
Version 0.9 asks for nothing, 2.0 also for "history", and 3.0 also for "proxy",
which the host never allows. The key is thrown away, so the extension's
id changes each time. Needs the openssl command."""

import hashlib
import io
import json
import os
import struct
import subprocess
import sys
import tempfile
import zipfile

SOURCE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "extension")


def openssl(*args):
    return subprocess.run(["openssl", *args], capture_output=True, check=True).stdout


def varint(n):
    out = b""
    while n > 127:
        out += bytes([n & 127 | 128])
        n >>= 7
    return out + bytes([n])


def field(number, data):
    return varint(number << 3 | 2) + varint(len(data)) + data


def package(version, more, nothing_else=False):
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for name in sorted(os.listdir(SOURCE)):
            with open(os.path.join(SOURCE, name), "rb") as f:
                data = f.read()
            if name == "manifest.json":
                manifest = json.loads(data)
                manifest["version"] = version
                manifest["permissions"] = more + ([] if nothing_else else manifest["permissions"])
                data = json.dumps(manifest).encode()
            z.writestr(zipfile.ZipInfo(name), data, zipfile.ZIP_DEFLATED)
    return out.getvalue()


def main():
    with tempfile.TemporaryDirectory() as tmp:
        key, signed = os.path.join(tmp, "key"), os.path.join(tmp, "signed")
        openssl("genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048", "-out", key)
        public = openssl("pkey", "-in", key, "-pubout", "-outform", "DER")
        id_bytes = hashlib.sha256(public).digest()[:16]
        crx_id = "".join(chr(97 + int(c, 16)) for c in id_bytes.hex())

        def crx(body):
            data = field(1, id_bytes)
            with open(signed, "wb") as f:
                f.write(b"CRX3 SignedData\0" + struct.pack("<I", len(data)) + data + body)
            signature = openssl("dgst", "-sha256", "-sign", key, signed)
            header = field(2, field(1, public) + field(2, signature)) + field(10000, data)
            return b"Cr24" + struct.pack("<II", 3, len(header)) + header + body

        print("// Made by pack_extension.py from extension/. Not to be edited.")
        print(f'\nconst char kTestExtensionId[] = "{crx_id}";')
        with open(os.path.join(sys.argv[1], "blink_extension.json"), "w") as f:
            f.write(json.dumps({"id": crx_id}) + "\n")
        for name, body in (
            ("kTestExtension0", package("0.9", [], nothing_else=True)),
            ("kTestExtension1", package("1.0", [])),
            ("kTestExtension2", package("2.0", ["history"])),
            ("kTestExtension3", package("3.0", ["history", "proxy"])),
        ):
            print(f"\nconst unsigned char {name}[] = {{")
            data = crx(body)
            if name[-1] != "0":  # only the host test uses that one
                path = os.path.join(sys.argv[1], f"blink_extension{name[-1]}.crx")
                with open(path, "wb") as f:
                    f.write(data)
            for i in range(0, len(data), 20):
                print("    " + ",".join(str(b) for b in data[i : i + 20]) + ",")
            print("};")


main()
