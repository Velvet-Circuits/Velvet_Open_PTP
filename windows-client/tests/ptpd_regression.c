#include "ptpd.h"
#include "e2e_time_pair.h"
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

static void test_aligned_delay(void)
{
    E2ePair p;
    int64_t delay = -1;
    e2eReset(&p);
    /* 75 ms phase offset; slope -500 ppm makes use of latest Sync negative.
     * Corrected forward at t3 = 74.75 ms; reverse = -74.682 ms. */
    e2eAdd(&p, 100000000000LL, 75000000, 1000);
    e2eRequest(&p, 65535, 100500000000LL, 1500);
    CHECK(!e2eResponse(&p, 0, -74682000, 1501));
    CHECK(e2eResponse(&p, 65535, -74682000, 1501));
    CHECK(!e2eResponse(&p, 65535, -74682000, 1502));
    CHECK(e2eTake(&p, 1501, &delay)==E2E_WAIT);
    e2eAdd(&p, 101000000000LL, 74500000, 2000);
    CHECK(74500000-74682000 < 0);
    CHECK(e2eTake(&p, 2000, &delay)==E2E_ACCEPT && delay==34000);
    CHECK(e2eTake(&p, 2000, &delay)==E2E_WAIT);
    /* Reverse sign / opposite slew; response after both anchors. */
    e2eReset(&p);
    e2eAdd(&p, 100000000000LL, -75000000, 1000);
    e2eRequest(&p, 0, 100500000000LL, 1500);
    e2eAdd(&p, 101000000000LL, -74500000, 2000);
    CHECK(e2eResponse(&p, 0, 74818000, 2100));
    CHECK(e2eTake(&p, 2100, &delay)==E2E_ACCEPT && delay==34000);
    e2eRequest(&p, 1, 100500000000LL, 2100);
    CHECK(e2eResponse(&p, 1, 74700000, 2101));
    CHECK(e2eTake(&p, 2101, &delay)==E2E_NEGATIVE && delay==34000);
    e2eRequest(&p, 2, 101500000000LL, 2200);
    CHECK(e2eResponse(&p, 2, 74818000, 2201));
    CHECK(e2eTake(&p, 12201, &delay)==E2E_EXPIRED);
    e2eRequest(&p, 3, 101500000000LL, 2300);
    CHECK(e2eAdd(&p, 104000000000LL, 1000000000, 3000)==1);
    CHECK(!e2eResponse(&p, 3, 0, 3000));
    /* No pre-request Sync anchor. */
    e2eReset(&p);
    e2eRequest(&p, 4, 101000000000LL, 1000);
    e2eAdd(&p, 102000000000LL, 75000000, 2000);
    CHECK(e2eResponse(&p, 4, -74932000, 2001));
    CHECK(e2eTake(&p, 2001, &delay)==E2E_NO_BRACKET);
}
static void test_acquisition_gate(void)
{
    PtpClock clock;
    RunTimeOpts opts;
    TimeInternal path = {0, 34000};
    memset(&clock,0,sizeof(clock));memset(&opts,0,sizeof(opts));
    opts.E2E_mode=TRUE;opts.noAdjust=FALSE;opts.ap=1;opts.ai=1;opts.s=6;
    clock.offsetFromMaster.nanoseconds=-75000000;
    updateClock(&opts,&clock); /* Any system-clock call aborts the test. */
    CHECK(clock.observed_drift==0);
    CHECK(commitE2ePathDelay(&clock.owd_filt,&opts,&clock,&path));
    CHECK(clock.meanPathDelay.nanoseconds==34000);
    path.nanoseconds=0;
    CHECK(!commitE2ePathDelay(&clock.owd_filt,&opts,&clock,&path));
    CHECK(clock.meanPathDelay.nanoseconds==34000);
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
    test_aligned_delay();
    test_acquisition_gate();
    if (failures) {
        fprintf(stderr, "%d regression assertion(s) failed\n", failures);
        return 1;
    }
    puts("PASS: signed time division and E2E delay rejection/recovery");
    return 0;
}
