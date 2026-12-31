/* Exercise the actual state-machine loop without real network or clock changes. */
#include "ptpd.h"
#include <setjmp.h>
#include <stdio.h>

RunTimeOpts rtOpts;
PtpClock *ptpClock;
BOOL show_debug_messages = FALSE;
static PtpClock test_clock;
static jmp_buf done;
static ULONGLONG tick;
static int scenario, attempts, sleeps, polls, shutdowns, failures;

static ULONGLONG mockTick(void) { return tick; }
static void mockSleep(DWORD ms) { ++sleeps; tick += ms; }
static Boolean mockShutdown(NetPath *net) { (void)net; ++shutdowns; return TRUE; }
static Boolean mockInit(NetPath *net, RunTimeOpts *opts, PtpClock *clock) {
    (void)net; (void)opts; (void)clock;
    ++attempts;
    return !(scenario == 1 && attempts <= 2);
}
static void mockData(RunTimeOpts *opts, PtpClock *clock) {
    clock->slaveOnly = opts->slaveOnly;
    clock->announceReceiptTimeout = 3;
    clock->logAnnounceInterval = scenario == 4 ? 5 : 1;
}
static void mockClock(RunTimeOpts *opts, PtpClock *clock) { (void)opts; (void)clock; }
static void mockTimer(void) {}
static Boolean mockExpired(UInteger16 index, IntervalTimer *timer) { (void)index; (void)timer; return FALSE; }
static int mockSelect(TimeInternal *time, NetPath *net) {
    (void)time; (void)net;
    ++polls;
    tick += 1000;
    if (polls >= (scenario == 4 ? 60 : 34)) longjmp(done, 1);
    if (scenario == 3 && polls == 1) return -1;
    return 0;
}

#define GetTickCount64 mockTick
#define Sleep mockSleep
#define netShutdown mockShutdown
#define netInit mockInit
#define initData mockData
#define initClock mockClock
#define initTimer mockTimer
#define timerExpired mockExpired
#define netSelect mockSelect
#include "protocol.c"

#define CHECK(c) do { if (!(c)) { printf("FAIL scenario %d: %s\n", scenario, #c); ++failures; } } while (0)
static void run(int which) {
    scenario = which;
    attempts = sleeps = polls = shutdowns = 0;
    tick = 0;
    memset(&test_clock, 0, sizeof(test_clock));
    memset(&rtOpts, 0, sizeof(rtOpts));
    ptpClock = &test_clock;
    rtOpts.noAdjust = TRUE;
    rtOpts.slaveOnly = TRUE;
    rtOpts.E2E_mode = TRUE;
    strcpy(rtOpts.ifaceName, "mock-interface");
    if (setjmp(done) == 0) protocol(&rtOpts, ptpClock);
    switch(which) {
    case 1: CHECK(attempts >= 3 && sleeps == 2 && polls == 34); break;
    case 2: CHECK(attempts == 2 && shutdowns == 2); break;
    case 3: CHECK(attempts >= 2 && shutdowns >= 2); break;
    case 4: CHECK(attempts == 1); break;
    }
    printf("scenario %d: init=%d shutdown=%d retry-sleeps=%d polls=%d\n", which, attempts, shutdowns, sleeps, polls);
}
int main(void) {
    run(1); /* Transient initialization failures must not terminate protocol(). */
    run(2); /* No master at normal announce interval: periodic multicast rejoin. */
    run(3); /* Fatal poll error progresses through FAULTY -> INITIALIZING. */
    run(4); /* A longer announce interval must not trigger premature rejoin. */
    if (failures) { printf("FAIL: %d state-machine assertions\n", failures); return 1; }
    puts("PASS: four state-machine scenarios");
    return 0;
}
