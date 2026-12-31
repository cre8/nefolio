// Decides whether Android offers this wallet when a website calls navigator.credentials.create({ digital }). Google Play
// services runs it in a sandbox, with the request of the website and what the app registered. The functions of the host are
// those of credentialmanager.h in https://github.com/digitalcredentialsdev/CMWallet. Built with build.sh
#include <stddef.h>
#include <stdint.h>

#define HOST(name) __attribute__((import_module("credman"), import_name(#name))) void name
HOST(GetRequestSize)(uint32_t *size);
HOST(GetRequestBuffer)(void *buffer);
HOST(GetCredentialsSize)(uint32_t *size);
__attribute__((import_module("credman"), import_name("ReadCredentialsBuffer"))) size_t
ReadCredentialsBuffer(void *buffer, size_t offset, size_t length);
HOST(AddStringIdEntry)(const char *id, const char *icon, size_t icon_length, const char *title, const char *subtitle,
                       const char *disclaimer, const char *warning);

// A request that is nested deeper is not one for this wallet
#define MAX_DEPTH 64

static const char *at, *end;

static void skip_space(void) {
  while (at < end && (*at == ' ' || *at == '\t' || *at == '\n' || *at == '\r')) at++;
}

static int take(char expected) {
  skip_space();
  if (at >= end || *at != expected) return 0;
  at++;
  return 1;
}

// Reads a string, and says whether it is `expected`. One that is written with escapes is never equal to it
static int read_string(const char *expected, int *equal) {
  if (!take('"')) return 0;
  const char *start = at;
  while (at < end && *at != '"') at += *at == '\\' ? 2 : 1;
  if (at >= end) return 0;
  const char *text = start;
  while (text < at && *expected && *text == *expected) text++, expected++;
  *equal = text == at && !*expected;
  at++;
  return 1;
}

// Calls `read` for each entry of an object or array, which has to read the value. An object has a key before it
typedef int (*Reader)(int depth, const char *key, int *found);

static int read_value(int depth);

static int read_entries(char open, char close, int depth, const char *key, Reader read, int *found) {
  if (depth > MAX_DEPTH || !take(open)) return 0;
  if (take(close)) return 1;
  do {
    int is_key = 1;
    if (open == '{' && (!read_string(key, &is_key) || !take(':'))) return 0;
    if (!(is_key && read ? read(depth + 1, key, found) : read_value(depth + 1))) return 0;
  } while (take(','));
  return take(close);
}

static int read_value(int depth) {
  int ignored;
  skip_space();
  if (at >= end) return 0;
  if (*at == '{') return read_entries('{', '}', depth, "", NULL, &ignored);
  if (*at == '[') return read_entries('[', ']', depth, "", NULL, &ignored);
  if (*at == '"') return read_string("", &ignored);
  const char *start = at;
  while (at < end && *at != ',' && *at != '}' && *at != ']' && *at != ' ' && *at != '\n' && *at != '\r' && *at != '\t') at++;
  return at > start;
}

static int read_protocol(int depth, const char *key, int *found) {
  int equal = 0;
  skip_space();
  if (at < end && *at != '"') return read_value(depth);
  if (!read_string("openid4vci-v1", &equal)) return 0;
  *found |= equal;
  return 1;
}

static int read_request(int depth, const char *key, int *found) {
  skip_space();
  if (at < end && *at != '{') return read_value(depth);
  return read_entries('{', '}', depth, "protocol", read_protocol, found);
}

static int read_requests(int depth, const char *key, int *found) {
  skip_space();
  if (at < end && *at != '[') return read_value(depth);
  return read_entries('[', ']', depth, "", read_request, found);
}

extern unsigned char __heap_base;

__attribute__((export_name("_start"))) void start(void) {
  uint32_t request_size = 0, options_size = 0;
  GetRequestSize(&request_size);
  GetCredentialsSize(&options_size);

  // Both, and a zero that ends the options in any case
  char *request = (char *)&__heap_base;
  uint64_t needed = (uint64_t)(uintptr_t)request + request_size + options_size + 1;
  uint64_t available = (uint64_t)__builtin_wasm_memory_size(0) * 65536;
  if (needed > available && __builtin_wasm_memory_grow(0, (needed - available + 65535) / 65536) == (size_t)-1) return;

  GetRequestBuffer(request);
  at = request;
  end = request + request_size;
  // Some hosts count a zero at the end
  while (end > at && end[-1] == 0) end--;
  int found = 0;
  if (!read_entries('{', '}', 0, "requests", read_requests, &found) || !found) return;
  skip_space();
  if (at != end) return;

  // What `register` in ReceiveCredentials.kt writes: the title, the subtitle and an icon, with a zero after each text
  char *options = request + request_size;
  ReadCredentialsBuffer(options, 0, options_size);
  char *options_end = options + options_size;
  *options_end = 0;
  char *subtitle = options;
  while (*subtitle) subtitle++;
  if (subtitle++ >= options_end) return;
  char *icon = subtitle;
  while (*icon) icon++;
  if (icon++ >= options_end) return;
  AddStringIdEntry("receive", icon, options_end - icon, options, subtitle, NULL, NULL);
}
