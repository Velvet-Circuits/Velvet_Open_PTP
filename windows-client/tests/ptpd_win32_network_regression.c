/* Network adapter regression: uses local ephemeral UDP ports, never PTP
 * ports 319/320, never writes the host clock or NIC/service configuration. */
#include "ptpd.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

BOOL show_debug_messages = FALSE;
void message(int priority, const char *format, ...) {(void)priority;(void)format;}
void getTime(TimeInternal *time) { time->seconds = time->nanoseconds = 0; }
int inet_aton(const char *cp, struct in_addr *inp) {
    inp->s_addr = inet_addr(cp);
    return inp->s_addr != INADDR_NONE;
}
static int failures;
#define CHECK(c) do { if (!(c)) { fprintf(stderr, "FAIL line %d: %s\n", __LINE__, #c); ++failures; } } while (0)

static SOCKET open_loopback(struct sockaddr_in *address) {
    SOCKET s = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
    u_long nb = 1;
    int size = sizeof(*address);
    if (s == INVALID_SOCKET) return s;
    memset(address, 0, sizeof(*address));
    address->sin_family = AF_INET;
    address->sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (ioctlsocket(s, FIONBIO, &nb) || bind(s, (struct sockaddr*)address, size) ||
        getsockname(s, (struct sockaddr*)address, &size)) {
        closesocket(s);
        return INVALID_SOCKET;
    }
    return s;
}

int main(void) {
    NetPath net;
    RunTimeOpts opts;
    PtpClock clock;
    IntervalTimer timers[TIMER_ARRAY_SIZE];
    struct sockaddr_in ev, gen, sender_address;
    SOCKET sender;
    Octet buf[PACKET_SIZE];
    TimeInternal time;
    ULONGLONG start, duration;

    setvbuf(stdout, NULL, _IONBF, 0);
    puts("stage: cold shutdown/partial initialization");
    memset(&net,0,sizeof(net));
    memset(&opts,0,sizeof(opts));
    memset(&clock,0,sizeof(clock));
    memset(timers,0,sizeof(timers));
    CHECK(netShutdownWSA2(&net)); /* unopened path is safe */
    strcpy(opts.ifaceName, "{00000000-0000-0000-0000-000000000000}");
    CHECK(!netInit(&net, &opts, &clock)); /* invalid interface: sockets must be cleaned */
    CHECK(!net.wsaStarted && net.eventSock == INVALID_SOCKET && net.generalSock == INVALID_SOCKET);
    CHECK(netInitWSA2(&net));
    puts("stage: open loopback sockets");
    net.eventSock = open_loopback(&ev);
    net.generalSock = open_loopback(&gen);
    sender = open_loopback(&sender_address);
    CHECK(net.eventSock != INVALID_SOCKET && net.generalSock != INVALID_SOCKET && sender != INVALID_SOCKET);
    if (failures) return 1;
    puts("stage: no-packet timeout and receives");
    CHECK(netRecvGeneralWSA2(buf, &net) == 0);
    CHECK(netRecvEventWSA2(buf, &time, &net) == 0);
    start = GetTickCount64();
    CHECK(netSelectWSA2(NULL, &net) == 0);
    duration = GetTickCount64() - start;
    CHECK(duration >= 50 && duration < 2000);
    CHECK(sendto(sender, "PTP", 3, 0, (struct sockaddr*)&gen, sizeof(gen)) == 3);
    CHECK(netSelectWSA2(NULL, &net) > 0);
    CHECK(netRecvGeneralWSA2(buf, &net) == 3 && memcmp(buf,"PTP",3) == 0);
    CHECK(sendto(sender, "EVT", 3, 0, (struct sockaddr*)&ev, sizeof(ev)) == 3);
    CHECK(netSelectWSA2(NULL, &net) > 0);
    CHECK(netRecvEventWSA2(buf, &time, &net) == 3 && memcmp(buf,"EVT",3) == 0);
    puts("stage: closed socket");
    closesocket(net.generalSock);
    net.generalSock = INVALID_SOCKET;
    CHECK(netRecvGeneralWSA2(buf, &net) < 0);
    CHECK(netSelectWSA2(NULL, &net) < 0);
    puts("stage: shutdown/reopen");
    closesocket(sender);
    CHECK(netShutdownWSA2(&net));
    CHECK(netShutdownWSA2(&net));
    CHECK(!net.wsaStarted && net.eventSock == INVALID_SOCKET && net.generalSock == INVALID_SOCKET);
    CHECK(netInitWSA2(&net));
    CHECK(netShutdownWSA2(&net));

    puts("stage: monotonic timers");
    initTimer();
    timerStart(0, 1, timers);
    CHECK(!timerExpired(0, timers));
    Sleep(1200);
    CHECK(timerExpired(0, timers));
    CHECK(!timerExpired(0, timers));
    if(failures) { fprintf(stderr,"%d assertion(s) failed\n",failures); return 1; }
    puts("PASS: partial-init cleanup, finite network wait, event/general UDP receive, real socket error propagation, repeated shutdown/reopen, monotonic timer");
    return 0;
}
