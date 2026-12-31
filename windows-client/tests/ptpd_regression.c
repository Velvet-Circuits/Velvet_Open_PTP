#include "ptpd.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* Test-only stubs: never access a real network or change the Windows clock. */
BOOL show_debug_messages = FALSE;
void message(int priority, const char *format, ...) { (void)priority; (void)format; }
void msgDump(PtpClock *clock) { (void)clock; }
void displayStats(RunTimeOpts *opts, PtpClock *clock) { (void)opts; (void)clock; }
Boolean adjFreq(Integer32 adjustment) { (void)adjustment; abort(); return FALSE; }
void getTime(TimeInternal *time) { (void)time; abort(); }
void setTime(TimeInternal *time) { (void)time; abort(); }

static int failures = 0;
#define CHECK(condition) do { if (!(condition)) { \
    fprintf(stderr, "FAIL line %d: %s\n", __LINE__, #condition); \
    ++failures; } } while (0)

static void check_division(Integer32 seconds, Integer32 nanoseconds,
                           int divisor, Integer32 want_s, Integer32 want_ns)
{
    TimeInternal t;
    t.seconds = seconds;
    t.nanoseconds = nanoseconds;
    divTime(&t, divisor);
    if (t.seconds != want_s || t.nanoseconds != want_ns) {
        fprintf(stderr, "divTime(%d s, %d ns, %d) -> %d s, %d ns; expected %d s, %d ns\n",
                seconds, nanoseconds, divisor, t.seconds, t.nanoseconds, want_s, want_ns);
    }
    CHECK(t.seconds == want_s && t.nanoseconds == want_ns);
}

static void test_e2e_delay(void)
{
    PtpClock clock;
    RunTimeOpts opts;
    TimeInternal correction;
    one_way_delay_filter filter;
    memset(&clock, 0, sizeof(clock));
    memset(&opts, 0, sizeof(opts));
    memset(&correction, 0, sizeof(correction));
    memset(&filter, 0, sizeof(filter));
    opts.offset_first_updated = TRUE;
    opts.noAdjust = TRUE;
    opts.s = 6;
    clock.meanPathDelay.nanoseconds = 34000;
    filter.y = 34000;
    filter.nsec_prev = 34000;
    filter.s_exp = 4;

    /* A negative combined sample matching the observed overflow. */
    clock.delay_req_send_time.seconds = 100;
    clock.delay_req_receive_time.seconds = 100;
    clock.delay_req_receive_time.nanoseconds = 100000;
    clock.delayMS.nanoseconds = -266672;
    updateDelay(&filter, &opts, &clock, &correction);
    CHECK(clock.meanPathDelay.seconds == 0);
    CHECK(clock.meanPathDelay.nanoseconds == 34000);
    CHECK(filter.s_exp == 4 && filter.y == 34000 && filter.nsec_prev == 34000);

    /* The next valid sample is accepted without losing the filter. */
    clock.delay_req_receive_time.nanoseconds = 50000;
    clock.delayMS.nanoseconds = 18000;
    updateDelay(&filter, &opts, &clock, &correction);
    CHECK(clock.meanPathDelay.seconds == 0);
    CHECK(clock.meanPathDelay.nanoseconds == 34000);
    CHECK(filter.s_exp == 5 && filter.y == 34000 && filter.nsec_prev == 34000);

    /* A physically absurd sample must not overwrite the valid estimate. */
    clock.delay_req_receive_time.seconds = 102;
    clock.delay_req_receive_time.nanoseconds = 0;
    clock.delayMS.nanoseconds = 0;
    updateDelay(&filter, &opts, &clock, &correction);
    CHECK(clock.meanPathDelay.seconds == 0);
    CHECK(clock.meanPathDelay.nanoseconds == 34000);
    CHECK(filter.s_exp == 5 && filter.y == 34000 && filter.nsec_prev == 34000);
}

int main(void)
{
    check_division(0, -166672, 2, 0, -83336);
    check_division(0, -1, 2, 0, 0);
    check_division(-1, -500000000, 2, 0, -750000000);
    check_division(1, 500000000, 2, 0, 750000000);
    check_division(0, 68000, 2, 0, 34000);
    check_division(0, 123, 0, 0, 123);
    test_e2e_delay();
    if (failures) {
        fprintf(stderr, "%d regression assertion(s) failed\n", failures);
        return 1;
    }
    puts("PASS: signed time division and E2E delay rejection/recovery");
    return 0;
}
