import jwt


def claims(token, key):
    # ruleid: py-jwt-verify-disabled
    a = jwt.decode(token, options={"verify_signature": False})
    # ruleid: py-jwt-verify-disabled
    b = jwt.decode(token, key, algorithms=["HS256", "none"])
    # ok: py-jwt-verify-disabled
    c = jwt.decode(token, key, algorithms=["HS256"])
    return a, b, c
