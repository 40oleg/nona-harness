# Sandbox

## wordcount.mjs

A small Node.js script that prints line, word and character counts for a file,
similar to `wc`.

### Running it

```sh
node sandbox/wordcount.mjs path/to/file.txt
```

Example:

```sh
node sandbox/wordcount.mjs README.md
# 12 80 512
```

### Output

A single line with three space-separated numbers:

```
<lines> <words> <chars>
```

- **lines** — number of newline characters in the file (same as `wc -l`).
- **words** — number of whitespace-separated tokens. An empty file has 0 words.
- **chars** — number of characters in the file, read as UTF-8 (counted by code point).

### Exit codes

- `0` — success.
- `1` — the file argument is missing, or the file does not exist or cannot be read.
  A usage or error message is printed to stderr.
