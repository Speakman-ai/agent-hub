def find(cursor, name):
    # ruleid: py-sql-string-built
    cursor.execute(f"SELECT * FROM users WHERE name = '{name}'")
    # ruleid: py-sql-string-built
    cursor.execute("SELECT * FROM users WHERE name = '%s'" % name)
    query = "SELECT * FROM users WHERE name = '{}'".format(name)
    # ruleid: py-sql-string-built
    cursor.execute(query)
    # ok: py-sql-string-built
    cursor.execute("SELECT * FROM users WHERE name = %s", (name,))
