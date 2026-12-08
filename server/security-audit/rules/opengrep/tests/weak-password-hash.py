import hashlib


def hashes(password, body):
    # ruleid: py-weak-password-hash
    a = hashlib.md5(password.encode()).hexdigest()
    # ok: py-weak-password-hash
    b = hashlib.md5(body).hexdigest()
    return a, b
