import os
import subprocess


def run(name):
    # ruleid: py-command-injection-shell-true
    subprocess.run(f"git log {name}", shell=True)
    # ruleid: py-command-injection-shell-true
    subprocess.check_output("ls " + name, shell=True)
    # ok: py-command-injection-shell-true
    subprocess.run(["git", "log", name])
    # ok: py-command-injection-shell-true
    subprocess.run("git status", shell=True)
    # ruleid: py-command-injection-os-system
    os.system("rm -rf " + name)
    # ok: py-command-injection-os-system
    os.system("make clean")
