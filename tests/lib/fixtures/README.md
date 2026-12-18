# Test fixtures

- `zip64.zip` holds a stored `a.txt` and a deflated `dir/b.xml`. It was written with Python's `zipfile` module after setting `zipfile.ZIP64_LIMIT` and `zipfile.ZIP_FILECOUNT_LIMIT` to 0, so it has ZIP64 end records and ZIP64 extra fields although it is small.
