from flask import Flask
from flask_cors import CORS

app = Flask(__name__)
# ruleid: py-cors-wildcard-credentials
CORS(app, supports_credentials=True)
# ruleid: py-cors-wildcard-credentials
CORS(app, origins=["*"], supports_credentials=True)
# ok: py-cors-wildcard-credentials
CORS(app, origins=["https://app.example.com"], supports_credentials=True)
# ok: py-cors-wildcard-credentials
CORS(app)
