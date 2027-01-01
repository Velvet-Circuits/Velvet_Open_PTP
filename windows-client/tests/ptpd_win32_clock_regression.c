/* Exercise the actual Windows adapter with mocked clock APIs. Never set the
 * live system clock: only the mocked Get/Set functions are called by tests. */
#include "ptpd.h"
#include <stdio.h>
#include <stdlib.h>

static DWORD nominal = 156250, applied = 156250;
static BOOL disabled = FALSE, get_ok = TRUE, set_ok = TRUE;
static int set_calls = 0, failures = 0, errors = 0;
BOOL show_debug_messages = FALSE;
void message(int priority, const char *format, ...) {
    (void)format;
    if (priority == LOG_ERR) ++errors;
}
static BOOL WINAPI mock_get(PDWORD a, PDWORD i, PBOOL d) {
    if (!get_ok) { SetLastError(ERROR_ACCESS_DENIED); return FALSE; }
    *a = applied; *i = nominal; *d = disabled;
    return TRUE;
}
static BOOL WINAPI mock_set(DWORD a, BOOL d) {
    ++set_calls;
    if (!set_ok) { SetLastError(ERROR_PRIVILEGE_NOT_HELD); return FALSE; }
    applied = d ? nominal : a; disabled = d;
    return TRUE;
}
static DWORD service_state = SERVICE_STOPPED;
static BOOL query_ok = TRUE, step_ok = TRUE;
static unsigned step_calls;
static SYSTEMTIME last_step;
static SC_HANDLE WINAPI mock_scm(LPCSTR a,LPCSTR b,DWORD access) {
    (void)a;(void)b;(void)access;return (SC_HANDLE)(UINT_PTR)1;
}
static SC_HANDLE WINAPI mock_service(SC_HANDLE h,LPCSTR name,DWORD access) {
    (void)h;(void)access;return !strcmp(name,"W32Time")?(SC_HANDLE)(UINT_PTR)2:NULL;
}
static BOOL WINAPI mock_query(SC_HANDLE h,LPSERVICE_STATUS s) {
    (void)h; memset(s,0,sizeof(*s));s->dwCurrentState=service_state;return query_ok;
}
static BOOL WINAPI mock_close(SC_HANDLE h) { (void)h;return TRUE; }
static BOOL WINAPI mock_step(const SYSTEMTIME *s) {
    ++step_calls;last_step=*s;return step_ok;
}
#define OpenSCManagerA mock_scm
#define OpenServiceA mock_service
#define QueryServiceStatus mock_query
#define CloseServiceHandle mock_close
#define SetSystemTime mock_step
#define GetSystemTimeAdjustment mock_get
#define SetSystemTimeAdjustment mock_set
#ifdef PTPD_V06_TIME_TESTS
static int legacy_calls, precise_calls, resolve_calls;
static BOOL precise_available = TRUE, force_legacy = FALSE, kernel_available = TRUE;
static VOID WINAPI mock_filetime(LPFILETIME t) {
    uint64_t ticks = (11644473600ULL + 1798675200ULL) * 10000000ULL + 1234567ULL;
    t->dwLowDateTime = (DWORD)ticks;
    t->dwHighDateTime = (DWORD)(ticks >> 32);
}
static VOID WINAPI mock_legacy(LPFILETIME t) { ++legacy_calls; mock_filetime(t); }
static VOID WINAPI mock_precise(LPFILETIME t) { ++precise_calls; mock_filetime(t); }
static HMODULE WINAPI mock_kernel(LPCSTR name) {
    (void)name;
    return kernel_available ? (HMODULE)(UINT_PTR)1 : NULL;
}
static FARPROC WINAPI mock_resolve(HMODULE h, LPCSTR name) {
    (void)h;
    ++resolve_calls;
    return precise_available && !strcmp(name, "GetSystemTimePreciseAsFileTime") ? (FARPROC)mock_precise : NULL;
}
static DWORD WINAPI mock_env(LPCSTR name, LPSTR value, DWORD size) {
    if (force_legacy && size >= 2 && !strcmp(name, "PTPD_LEGACY_TIMESTAMP")) {
        value[0] = '1'; value[1] = 0;
        return 1;
    }
    return 0;
}
#define GetSystemTimeAsFileTime mock_legacy
#define GetModuleHandleA mock_kernel
#define GetProcAddress mock_resolve
#define GetEnvironmentVariableA mock_env
#endif
#include "dep/sys_win32.c"
#undef GetSystemTimeAdjustment
#undef SetSystemTimeAdjustment

#define CHECK(c) do { if (!(c)) { fprintf(stderr, "FAIL line %d: %s\n", __LINE__, #c); ++failures; } } while (0)
static void check_adj(Integer32 ppb, DWORD expected) {
    CHECK(adjFreqWin32(ppb));
    CHECK(applied == expected && !disabled);
}
int main(void) {
#ifdef PTPD_V06_TIME_TESTS
    TimeInternal stamp;
    initializeTimeWin32();
    CHECK(!strcmp(utcTimestampMode,"precise"));
    getTimeWin32(&stamp); getTimeWin32(&stamp);
    CHECK(precise_calls == 2 && legacy_calls == 0 && resolve_calls == 1);
    CHECK(stamp.seconds == 1798675200 && stamp.nanoseconds == 123456700);
    precise_available = FALSE;
    initializeTimeWin32(); getTimeWin32(&stamp);
    CHECK(!strcmp(utcTimestampMode,"legacy-fallback") && legacy_calls == 1);
    CHECK(stamp.seconds == 1798675200 && stamp.nanoseconds == 123456700);
    precise_available = TRUE; force_legacy = TRUE;
    initializeTimeWin32(); getTimeWin32(&stamp);
    CHECK(!strcmp(utcTimestampMode,"legacy-forced") && legacy_calls == 2 && resolve_calls == 2);
    force_legacy = FALSE; kernel_available = FALSE;
    initializeTimeWin32(); getTimeWin32(&stamp);
    CHECK(!strcmp(utcTimestampMode,"legacy-fallback") && legacy_calls == 3 && resolve_calls == 2);
    puts("PASS: precise UTC selection, single API resolution, FILETIME conversion, forced legacy and missing-API fallback (mocked APIs)");
#endif
    CHECK(ReleaseSystemTimeAdjustment() && set_calls == 0);
    check_adj(0, 156250);
    check_adj(73000, 156261);
    check_adj(-73000, 156239);
    check_adj(512000, 156330);
    check_adj(-512000, 156170);
    check_adj(999999, 156330);
    check_adj(-999999, 156170);
    check_adj(3200, 156251);
    check_adj(-3200, 156249);
    nominal = 100000;
    check_adj(100000, 100010);
    check_adj(-100000, 99990);
    get_ok = FALSE;
    { int old = set_calls; CHECK(!adjFreqWin32(0)); CHECK(set_calls == old); }
    get_ok = TRUE;
    nominal = 0;
    { int old = set_calls; CHECK(!adjFreqWin32(0)); CHECK(set_calls == old); }
    nominal = 156250;
    set_ok = FALSE;
    CHECK(!adjFreqWin32(0));
    CHECK(!ReleaseSystemTimeAdjustment());
    set_ok = TRUE;
    CHECK(ReleaseSystemTimeAdjustment());
    CHECK(disabled && applied == nominal);
    { int old = set_calls; CHECK(ReleaseSystemTimeAdjustment()); CHECK(set_calls == old); }
    CHECK(errors == 4);
#ifdef PTPD_V06_TIME_TESTS
    CHECK(fastStepAdjustWin32(-200000000LL));
    CHECK(step_calls==1 && last_step.wMilliseconds==323);
    CHECK(fastStepAdjustWin32(200000000LL));
    CHECK(step_calls==2 && last_step.wMilliseconds==923);
    service_state=SERVICE_RUNNING;
    CHECK(!fastStepAdjustWin32(200000000LL) && step_calls==2);
    service_state=SERVICE_STOPPED;query_ok=FALSE;
    CHECK(!fastStepAdjustWin32(200000000LL) && step_calls==2);
    query_ok=TRUE;
    CHECK(!fastStepAdjustWin32(1000000000LL) && step_calls==2);
    CHECK(!fastStepAdjustWin32(-1000000000LL) && step_calls==2);
    step_ok=FALSE;
    CHECK(!fastStepAdjustWin32(-200000000LL) && step_calls==3);
    puts("PASS: signed initial clock step, millisecond conversion, W32Time exclusion, bounds and API failure (mocked APIs)");
#endif
    if (failures) { fprintf(stderr, "%d assertion(s) failed\n", failures); return 1; }
    puts("PASS: absolute Win32 adjustment, signed rounding, saturation, nominal increment, API failures and orderly release (mocked APIs)");
    return 0;
}
