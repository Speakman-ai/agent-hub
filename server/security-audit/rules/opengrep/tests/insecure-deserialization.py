import json
import marshal
import pickle

import yaml


def load(blob, text):
    # ruleid: py-pickle-load
    obj = pickle.loads(blob)
    # ok: py-pickle-load, py-marshal-load
    data = json.loads(blob)
    # ruleid: py-marshal-load
    code = marshal.loads(blob)
    # ruleid: py-yaml-unsafe-load
    doc = yaml.load(text)
    # ruleid: py-yaml-unsafe-load
    doc2 = yaml.load(text, Loader=yaml.Loader)
    # ok: py-yaml-unsafe-load
    safe = yaml.load(text, Loader=yaml.SafeLoader)
    # ok: py-yaml-unsafe-load
    safe2 = yaml.safe_load(text)
    return obj, code, data, doc, doc2, safe, safe2
