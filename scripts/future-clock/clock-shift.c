/*
 * LD_PRELOAD library that moves the wall clock of a process and its children by
 * CLOCK_SHIFT_SECONDS. Built and loaded by clock.mjs.
 *
 * It has to sit at the C library, below JavaScript: SQLite's datetime('now') and
 * git read the time there. File times move with the clock (read and written), or
 * every file a test has just created would look as old as the shift. Node reads
 * them with a raw statx through syscall(), which faketime does not cover.
 *
 * Children get it even when they are started with an environment of their own.
 *
 * Elapsed time (CLOCK_MONOTONIC) is left alone, so timers run normally. Statically
 * linked programs do not load this and keep the real clock.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

extern char **environ;

#define REAL(name) \
  static __typeof__(name) *real; \
  if (!real) real = (__typeof__(name) *)dlsym(RTLD_NEXT, #name)

static long shift(void) {
  static long seconds;
  static int ready;
  if (!ready) {
    const char *value = getenv("CLOCK_SHIFT_SECONDS");
    seconds = value ? atol(value) : 0;
    ready = 1;
  }
  return seconds;
}

int clock_gettime(clockid_t id, struct timespec *ts) {
  REAL(clock_gettime);
  int rc = real(id, ts);
  if (rc == 0 && (id == CLOCK_REALTIME || id == CLOCK_REALTIME_COARSE)) ts->tv_sec += shift();
  return rc;
}

int gettimeofday(struct timeval *restrict tv, void *restrict tz) {
  REAL(gettimeofday);
  int rc = real(tv, tz);
  if (rc == 0) tv->tv_sec += shift();
  return rc;
}

time_t time(time_t *out) {
  struct timespec ts;
  clock_gettime(CLOCK_REALTIME, &ts);
  if (out) *out = ts.tv_sec;
  return ts.tv_sec;
}

static int moved_stat(int rc, struct stat *st) {
  if (rc == 0) {
    st->st_atim.tv_sec += shift();
    st->st_mtim.tv_sec += shift();
    st->st_ctim.tv_sec += shift();
  }
  return rc;
}

static void move_statx(struct statx *st) {
  st->stx_atime.tv_sec += shift();
  st->stx_mtime.tv_sec += shift();
  st->stx_ctime.tv_sec += shift();
  st->stx_btime.tv_sec += shift();
}

int stat(const char *restrict path, struct stat *restrict st) {
  REAL(stat);
  return moved_stat(real(path, st), st);
}

int lstat(const char *restrict path, struct stat *restrict st) {
  REAL(lstat);
  return moved_stat(real(path, st), st);
}

int fstat(int fd, struct stat *st) {
  REAL(fstat);
  return moved_stat(real(fd, st), st);
}

int fstatat(int dir, const char *restrict path, struct stat *restrict st, int flags) {
  REAL(fstatat);
  return moved_stat(real(dir, path, st, flags), st);
}

/* On 64-bit Linux these have the same layout as the functions above. */
int stat64(const char *restrict path, struct stat64 *restrict st) {
  return stat(path, (struct stat *)st);
}
int lstat64(const char *restrict path, struct stat64 *restrict st) {
  return lstat(path, (struct stat *)st);
}
int fstat64(int fd, struct stat64 *st) { return fstat(fd, (struct stat *)st); }
int fstatat64(int dir, const char *restrict path, struct stat64 *restrict st, int flags) {
  return fstatat(dir, path, (struct stat *)st, flags);
}

int statx(int dir, const char *restrict path, int flags, unsigned mask,
          struct statx *restrict st) {
  REAL(statx);
  int rc = real(dir, path, flags, mask, st);
  if (rc == 0) move_statx(st);
  return rc;
}

long syscall(long number, ...) {
  REAL(syscall);
  long a[6];
  va_list args;
  va_start(args, number);
  for (int i = 0; i < 6; i++) a[i] = va_arg(args, long);
  va_end(args);
  long rc = real(number, a[0], a[1], a[2], a[3], a[4], a[5]);
  if (rc == 0 && number == SYS_statx) move_statx((struct statx *)a[4]);
  return rc;
}

static const struct timespec *stored_times(const struct timespec in[2], struct timespec out[2]) {
  if (!in) return NULL;
  for (int i = 0; i < 2; i++) {
    out[i] = in[i];
    if (in[i].tv_nsec != UTIME_NOW && in[i].tv_nsec != UTIME_OMIT) out[i].tv_sec -= shift();
  }
  return out;
}

int utimensat(int dir, const char *path, const struct timespec times[2], int flags) {
  REAL(utimensat);
  struct timespec stored[2];
  return real(dir, path, stored_times(times, stored), flags);
}

int futimens(int fd, const struct timespec times[2]) {
  REAL(futimens);
  struct timespec stored[2];
  return real(fd, stored_times(times, stored));
}

static const char *const CARRIED[] = {"LD_PRELOAD", "CLOCK_SHIFT_SECONDS"};
#define CARRIED_COUNT 2
static char carried[CARRIED_COUNT][4096];

/* At load, because Node replaces `environ` before it starts a child. */
__attribute__((constructor)) static void remember(void) {
  for (int i = 0; i < CARRIED_COUNT; i++) {
    const char *value = getenv(CARRIED[i]);
    size_t name = strlen(CARRIED[i]);
    if (!value || name + strlen(value) + 2 > sizeof carried[i]) continue;
    strcpy(carried[i], CARRIED[i]);
    carried[i][name] = '=';
    strcpy(carried[i] + name + 1, value);
  }
  shift();
}

static int count(char *const *env) {
  int n = 0;
  while (env && env[n]) n++;
  return n;
}

/* `env` and what it lacks of ours. Runs between fork and exec, so it allocates nothing. */
static char *const *with_clock(char *const *env, char **out) {
  int n = count(env);
  if (n) memcpy(out, env, n * sizeof *out);
  for (int i = 0; i < CARRIED_COUNT; i++) {
    size_t name = strlen(CARRIED[i]) + 1;
    int there = !carried[i][0];
    for (int j = 0; env && env[j] && !there; j++) there = !strncmp(env[j], carried[i], name);
    if (!there) out[n++] = carried[i];
  }
  out[n] = NULL;
  return out;
}

int execve(const char *path, char *const argv[], char *const env[]) {
  REAL(execve);
  char *merged[count(env) + CARRIED_COUNT + 1];
  return real(path, argv, with_clock(env, merged));
}

int execvpe(const char *file, char *const argv[], char *const env[]) {
  REAL(execvpe);
  char *merged[count(env) + CARRIED_COUNT + 1];
  return real(file, argv, with_clock(env, merged));
}

int execvp(const char *file, char *const argv[]) { return execvpe(file, argv, environ); }
int execv(const char *path, char *const argv[]) { return execve(path, argv, environ); }
