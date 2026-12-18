#include <stdio.h>
int peek_add(int a, int b);
int main(int argc, char **argv) { printf("%d\n", peek_add(argc, 2)); puts(argv[0]); return 0; }
