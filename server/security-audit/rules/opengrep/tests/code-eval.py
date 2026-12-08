def run(expr):
    # ruleid: py-eval-dynamic
    eval(expr)
    # ruleid: py-eval-dynamic
    exec("x = " + expr)
    # ok: py-eval-dynamic
    eval("1 + 1")
