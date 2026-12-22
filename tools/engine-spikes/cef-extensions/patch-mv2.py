"""Emulates patches/cef-allow-mv2: makes both manifest_v2_util::IsExtensionAffected
overloads return false in a COPY of libcef.so. Experiment only."""
import re, sys
p = sys.argv[1]; b = bytearray(open(p, "rb").read())
# cmpl $2,%edi; jg; cmpl $8,%esi; ja; movl $0x10a,%ecx; btl %esi,%ecx
a = [m.start() for m in re.finditer(rb"\x31\xc0\x83\xff\x02\x7f.\x83\xfe\x08\x77.\xb9\x0a\x01\x00\x00\x0f\xa3\xf1", b, re.S)]
# cmpl $2,%r15d; jle +4; xorl %eax,%eax; jmp; movl %eax,%ecx; xorl; cmpl $8,%ebx
c = [m.start() for m in re.finditer(rb"\x41\x83\xff\x02\x7e\x04\x31\xc0\xeb.\x89\xc1\x31\xc0\x83\xfb\x08\x77.\xba\x0a\x01\x00\x00", b, re.S)]
print("matches", len(a), len(c)); assert len(a) == 1 and len(c) == 1
b[a[0] + 5] = 0xEB                      # jg -> jmp (return 0)
b[c[0] + 4:c[0] + 6] = b"\x90\x90"      # drop jle: always the "false" arm
open(p, "wb").write(b)
