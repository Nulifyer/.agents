# binary-peek fixtures

The sources are in `src/`. Zig 0.17.1 built the Mach-O files from `lib.c` and `main.c`, and .NET SDK 11.0.101 built the assembly from `Fixture.cs` and `Peek.Fixture.csproj`.

The Mach-O files are stored gzipped (`gzip -9 -n`) because 16 KB page alignment pads the arm64 images to about 50 KB of mostly zeros. Tests unzip them into a temporary folder.

| File | Command |
| --- | --- |
| `main-arm64.gz` | `zig cc -target aarch64-macos -Os main.c -o main-arm64 -L. -lpeek-arm64`, linked against `zig cc -target aarch64-macos -Os -shared lib.c -o libpeek-arm64.dylib -Wl,-install_name,@rpath/libpeek.dylib` |
| `main-x86_64.gz` | The same two commands with `-target x86_64-macos` |
| `libpeek-x86_64.dylib.gz` | `zig cc -target x86_64-macos -Os -shared lib.c -o libpeek-x86_64.dylib -Wl,-install_name,@rpath/libpeek.dylib` |
| `lib-arm64.o.gz` | `zig cc -target aarch64-macos -Os -c lib.c -o lib-arm64.o` |
| `Peek.Fixture.dll` | `dotnet build -c Release -o out` in a folder holding `Fixture.cs` and `Peek.Fixture.csproj` |

Tests build universal files from the two `main-*` executables, and build the remaining edge cases byte by byte: big-endian and 32-bit headers, truncated files, a looping export trie, and chained fixups.
