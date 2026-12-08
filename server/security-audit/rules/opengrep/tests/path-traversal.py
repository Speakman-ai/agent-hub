import os

from flask import Flask, request, send_file
from werkzeug.utils import secure_filename

app = Flask(__name__)
BASE = "/srv/files"


@app.route("/file")
def get_file():
    name = request.args.get("name")
    # ruleid: py-path-traversal-request-path
    with open(os.path.join(BASE, name)) as fh:
        text = fh.read()
    # ok: py-path-traversal-request-path
    with open(os.path.join(BASE, secure_filename(name))) as fh:
        text += fh.read()
    # basename keeps "..": not a sanitizer.
    # ruleid: py-path-traversal-request-path
    os.remove(os.path.join(BASE, os.path.basename(name)))
    # ruleid: py-path-traversal-request-path
    return send_file(os.path.join(BASE, request.args["doc"]))


@app.route("/nested")
def nested():
    # The read happens before secure_filename sees its result.
    # ruleid: py-path-traversal-request-path
    return secure_filename(open(request.args["path"]).read())
