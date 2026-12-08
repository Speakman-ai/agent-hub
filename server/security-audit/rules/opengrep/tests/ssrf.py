import requests
from flask import Flask, request

app = Flask(__name__)


@app.route("/proxy")
def proxy():
    url = request.args.get("url")
    # ruleid: py-ssrf-request-url
    r = requests.get(url)
    # ok: py-ssrf-request-url
    s = requests.get("https://api.example.com/status")
    return r.text + s.text
