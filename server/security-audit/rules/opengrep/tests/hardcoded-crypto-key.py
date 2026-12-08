import os

from Crypto.Cipher import AES


def seal(data, key):
    # ruleid: py-hardcoded-cipher-key
    a = AES.new(b"0123456789abcdef", AES.MODE_GCM)
    # ruleid: py-hardcoded-cipher-key
    b = AES.new(key, AES.MODE_CBC, b"0000000000000000")
    # ok: py-hardcoded-cipher-key
    c = AES.new(key, AES.MODE_CBC, os.urandom(16))
    return a, b, c
