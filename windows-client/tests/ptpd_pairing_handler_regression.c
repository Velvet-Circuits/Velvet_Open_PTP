/* Test the actual protocol.c handlers with a deterministic monotonic timer
 * and mocked servo calls. No sockets, timers or system-clock adjustments. */
#include "ptpd.h"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

RunTimeOpts rtOpts;
PtpClock *ptpClock;
BOOL show_debug_messages = FALSE;
static PtpClock test_clock;
static uint64_t fakeTick;
static unsigned updates;
static int stepOffset;
static TimeInternal received, origin, correction;

static ULONGLONG testTick(void) { return fakeTick; }
static void testInitClock(RunTimeOpts *opts, PtpClock *clock) { (void)opts; (void)clock; }
static void testUpdateOffset(TimeInternal *o, TimeInternal *r,
    offset_from_master_filter *filter, RunTimeOpts *opts, PtpClock *clock, TimeInternal *c)
{
    (void)filter; (void)opts;
    origin = *o; received = *r; correction = *c;
    clock->offsetFromMaster.seconds = stepOffset;
    clock->offsetFromMaster.nanoseconds = 0;
}
static void testUpdateClock(RunTimeOpts *opts, PtpClock *clock)
{ (void)opts; (void)clock; ++updates; }

#define GetTickCount64 testTick
#define initClock testInitClock
#define updateOffset testUpdateOffset
#define updateClock testUpdateClock
#include "protocol.c"
#undef GetTickCount64
#undef initClock
#undef updateOffset
#undef updateClock

/* Use the public state-transition path between scenarios. */
static void session(void)
{
    memset(&test_clock, 0, sizeof(test_clock));
    memset(&rtOpts, 0, sizeof(rtOpts));
    rtOpts.noAdjust = TRUE;
    rtOpts.E2E_mode = TRUE;
    test_clock.parentPortIdentity.clockIdentity[0] = 1;
    test_clock.parentPortIdentity.portNumber = 1;
    test_clock.domainNumber = 10;
    test_clock.announceReceiptTimeout = 3;
    fakeTick = 100;
    updates = 0;
    stepOffset = 0;
    ptpClock = &test_clock;
    toState(PTP_SLAVE, &rtOpts, &test_clock);
}

static void timestamp(Octet *buf, unsigned sec, unsigned ns)
{
    int i;
    memset(buf, 0, PACKET_SIZE);
    for (i=0; i<4; i++) {
        buf[36+i] = (Octet)(sec >> (24-8*i));
        buf[40+i] = (Octet)(ns >> (24-8*i));
    }
}

/* Reproduce the dispatcher contract: current domain and validated lengths. */
static void packet(uint16_t seq, int kind, int ns, unsigned corr, int foreign)
{
    MsgHeader *header = &test_clock.msgTmpHeader;
    TimeInternal receive;
    memset(header, 0, sizeof(*header));
    header->domainNumber = test_clock.domainNumber;
    header->sourcePortIdentity = test_clock.parentPortIdentity;
    if (foreign) header->sourcePortIdentity.clockIdentity[0] ^= 0x7f;
    header->sequenceId = seq;
    header->correctionfield.lsb = corr << 16;
    header->flagField[0] = kind == 0 ? 0 : TWO_STEP_FLAG;
    timestamp(test_clock.msgIbuf, 99, ns);
    receive.seconds = 100;
    receive.nanoseconds = ns;
    if (kind == 2)
        handleFollowUp(header, test_clock.msgIbuf, FOLLOW_UP_LENGTH, FALSE, &rtOpts, &test_clock);
    else
        handleSync(header, test_clock.msgIbuf, SYNC_LENGTH, &receive, FALSE, &rtOpts, &test_clock);
    fakeTick++;
}

#define SYNC(seq, ns, corr) packet(seq, 1, ns, corr, 0)
#define FOLLOW(seq, ns, corr) packet(seq, 2, ns, corr, 0)
#define ONE(seq, ns, corr) packet(seq, 0, ns, corr, 0)
#define CHECK(x) do { if (!(x)) { fprintf(stderr, "  line %d: %s\n", __LINE__, #x); return 0; } } while (0)

static int replay(void)
{
    unsigned i, correct = 0;
    session();
    /* Synthetic sequence IDs, same 13/27 order mix as the diagnostic trace. */
    for (i=1; i<=40; i++) {
        unsigned before = updates;
        fakeTick = 1000ULL * i;
        if (i <= 13) { SYNC(i, 100+i, 11); FOLLOW(i, 200+i, 22); }
        else { FOLLOW(i, 200+i, 22); SYNC(i, 100+i, 11); }
        if (updates == before+1 && received.seconds==100 && received.nanoseconds==100+i &&
            origin.seconds==99 && origin.nanoseconds==200+i && correction.seconds==0 &&
            correction.nanoseconds==33) correct++;
    }
    printf("  %u/40 accepted with correct timestamps and correction\n", correct);
    CHECK(updates==40 && correct==40);
    return 1;
}

static int interleave(void)
{
    session();
    SYNC(10,101,11); FOLLOW(11,202,22); SYNC(10,999,99);
    CHECK(updates==0);
    FOLLOW(10,102,12);
    CHECK(updates==1 && received.nanoseconds==101 && origin.nanoseconds==102 && correction.nanoseconds==23);
    SYNC(11,201,21);
    CHECK(updates==2 && received.nanoseconds==201 && origin.nanoseconds==202 && correction.nanoseconds==43);
    FOLLOW(11,300,30); SYNC(10,301,31); FOLLOW(10,302,32);
    CHECK(updates==2);
    return 1;
}

static int rollover(void)
{
    session();
    SYNC(65535,1,1); FOLLOW(65535,2,2);
    FOLLOW(0,3,3); SYNC(0,4,4);
    CHECK(updates==2 && received.nanoseconds==4 && origin.nanoseconds==3);
    SYNC(65535,5,5); FOLLOW(65535,6,6);
    CHECK(updates==2);
    return 1;
}

static int parentChange(void)
{
    session(); SYNC(10,101,10);
    test_clock.parentPortIdentity.portNumber = 2;
    FOLLOW(10,202,20);
    CHECK(updates==0);
    SYNC(10,201,21);
    CHECK(updates==1 && received.nanoseconds==201 && origin.nanoseconds==202);
    test_clock.domainNumber = 11;
    FOLLOW(10,302,30); SYNC(10,301,31);
    CHECK(updates==2 && received.nanoseconds==301 && origin.nanoseconds==302);
    return 1;
}

static int expiration(void)
{
    session(); SYNC(21,101,11);
    fakeTick += 4000;
    FOLLOW(21,102,12);
    CHECK(updates==0);
    SYNC(21,201,21);
    CHECK(updates==1 && received.nanoseconds==201 && origin.nanoseconds==102);
    return 1;
}

static int bounded(void)
{
    unsigned i;
    session();
    for(i=1;i<=9;i++) SYNC(i,100+i,i);
    FOLLOW(1,201,1); CHECK(updates==0);
    FOLLOW(9,209,9); CHECK(updates==1 && received.nanoseconds==109);
    return 1;
}

static int oneStep(void)
{
    session(); SYNC(20,101,11); ONE(21,102,12);
    CHECK(updates==1 && correction.nanoseconds==12);
    FOLLOW(20,103,13); ONE(21,104,14); SYNC(21,105,15); FOLLOW(21,106,16);
    CHECK(updates==1);
    FOLLOW(22,108,18); SYNC(22,107,17);
    CHECK(updates==2 && received.nanoseconds==107 && origin.nanoseconds==108);
    return 1;
}

static int stepInvalidates(void)
{
    session();
    SYNC(20,101,11); SYNC(21,201,21);
    test_clock.meanPathDelay.nanoseconds = 34000;
    rtOpts.noAdjust = FALSE; stepOffset = 1;
    FOLLOW(20,102,12);
    CHECK(updates==1);
    stepOffset = 0; rtOpts.noAdjust = TRUE;
    FOLLOW(21,202,22);
    CHECK(updates==1);
    SYNC(22,301,31); FOLLOW(22,302,32);
    CHECK(updates==2);
    /* Also invalidate pending receive timestamps when a one-step sync steps time. */
    session(); SYNC(31,301,31);
    test_clock.meanPathDelay.nanoseconds = 34000;
    rtOpts.noAdjust = FALSE; stepOffset = 1; ONE(30,201,21);
    CHECK(updates==1); stepOffset=0; rtOpts.noAdjust=TRUE;
    FOLLOW(31,302,32); CHECK(updates==1);
    return 1;
}

static int stateReset(void)
{
    session(); SYNC(100,101,11); FOLLOW(100,102,12); SYNC(101,201,21);
    toState(PTP_LISTENING,&rtOpts,&test_clock);
    toState(PTP_SLAVE,&rtOpts,&test_clock);
    FOLLOW(101,202,22); CHECK(updates==1);
    SYNC(1,301,31); FOLLOW(1,302,32);
    CHECK(updates==2);
    return 1;
}

static int foreignParent(void)
{
    session(); SYNC(10,101,11);
    packet(10,2,999,99,1); CHECK(updates==0);
    FOLLOW(10,102,12);
    CHECK(updates==1 && correction.nanoseconds==23 && origin.nanoseconds==102);
    return 1;
}

int main(void)
{
    unsigned i, passed=0;
    struct { const char *name; int (*test)(void); } tests[] = {
        {"40 two-step pairs (13 normal, 27 reordered)", replay},
        {"interleaved sequences and duplicate timestamps", interleave},
        {"sequence rollover and late rejection", rollover},
        {"parent port and domain change", parentChange},
        {"four-second expiration", expiration},
        {"bounded eight-slot cache", bounded},
        {"one-step watermark", oneStep},
        {"clock step invalidation", stepInvalidates},
        {"state transition reset", stateReset},
        {"foreign parent rejection", foreignParent}
    };
    for(i=0;i<sizeof(tests)/sizeof(tests[0]);i++) {
        int ok = tests[i].test(); passed += ok;
        printf("%s %s\n", ok?"PASS":"FAIL", tests[i].name);
    }
    printf("%u/%u cases passed\n", passed, (unsigned)(sizeof(tests)/sizeof(tests[0])));
    return passed==sizeof(tests)/sizeof(tests[0])?0:1;
}
