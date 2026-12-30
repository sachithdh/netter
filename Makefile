CC ?= cc
CLANG ?= clang
MULTIARCH := $(shell $(CC) -print-multiarch)

.PHONY: all
all: build/netpulse-probe build/usage.bpf.o

build/netpulse-probe: probe/main.c probe/usage.h
	mkdir -p build
	$(CC) $(CPPFLAGS) $(CFLAGS) -O2 -Wall -Wextra -Werror $(LDFLAGS) -o $@ $< -lbpf

build/usage.bpf.o: probe/usage.bpf.c probe/usage.h
	mkdir -p build
	$(CLANG) -g -O2 -Wall -Werror -target bpf -I/usr/include/$(MULTIARCH) -c $< -o $@
