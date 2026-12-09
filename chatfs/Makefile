CARGO ?= cargo

.PHONY: all build release check fmt clippy test clean

all: build

build:
	$(CARGO) build --locked

release:
	$(CARGO) build --release --locked

check: fmt-check clippy test

fmt:
	$(CARGO) fmt --all

fmt-check:
	$(CARGO) fmt --all -- --check

clippy:
	$(CARGO) clippy --locked --all-targets -- -D warnings

test:
	$(CARGO) test --locked

clean:
	$(CARGO) clean
