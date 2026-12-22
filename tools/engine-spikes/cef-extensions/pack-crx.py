"""pack-crx.py <ext dir> <out dir> [--tamper]: CRX3 + update.xml + policy, for
the forced-install test. Uses the openssl CLI; the key is thrown away."""
import hashlib, io, json, os, struct, subprocess, sys, zipfile
src, out = sys.argv[1:3]; os.makedirs(out + "/policy/managed", exist_ok=True)
key = out + "/key.pem"
ossl = lambda *a, i=None: subprocess.run(["openssl", *a], input=i, capture_output=True, check=True).stdout
ossl("genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048", "-out", key)
pub = ossl("pkey", "-in", key, "-pubout", "-outform", "DER")
z = io.BytesIO()
with zipfile.ZipFile(z, "w", zipfile.ZIP_DEFLATED) as f:
    for n in sorted(os.listdir(src)): f.write(os.path.join(src, n), n)
z = z.getvalue()
def vi(n):
    r = b""
    while n > 127: r += bytes([n & 127 | 128]); n >>= 7
    return r + bytes([n])
def fld(n, b): return vi(n << 3 | 2) + vi(len(b)) + b
cid = hashlib.sha256(pub).digest()[:16]
signed = fld(1, cid)
open(out + "/tbs", "wb").write(b"CRX3 SignedData\0" + struct.pack("<I", len(signed)) + signed + z)
sig = ossl("dgst", "-sha256", "-sign", key, out + "/tbs")
hdr = fld(2, fld(1, pub) + fld(2, sig)) + fld(10000, signed)
if "--tamper" in sys.argv: z = z[:60] + bytes([z[60] ^ 1]) + z[61:]
open(out + "/ext.crx", "wb").write(b"Cr24" + struct.pack("<II", 3, len(hdr)) + hdr + z)
eid = "".join(chr(97 + int(c, 16)) for c in cid.hex())
U = "http://127.0.0.1:8787/files/"
open(out + "/update.xml", "w").write(f"<?xml version='1.0'?><gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'><app appid='{eid}'><updatecheck codebase='{U}ext.crx' version='1.0'/></app></gupdate>")
json.dump({"ExtensionInstallForcelist": [f"{eid};{U}update.xml"]}, open(out + "/policy/managed/p.json", "w"))
os.remove(key); print(eid)
