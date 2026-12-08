import requests


def get(url):
    # ruleid: py-tls-verify-false
    a = requests.get(url, verify=False)
    # ok: py-tls-verify-false
    b = requests.get(url, verify="/etc/ssl/ca.pem")
    return a, b
