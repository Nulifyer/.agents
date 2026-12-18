#include <stdio.h>
#include <stdlib.h>
#include <string.h>
int peek_counter = 3;
int peek_add(int a, int b) { return a + b; }
const char *peek_name(void) { return strdup("peek"); }
void peek_print(const char *s) { printf("%s\n", s); }
static int hidden(int x) { return x * 2; }
int peek_twice(int x) { return hidden(x); }
