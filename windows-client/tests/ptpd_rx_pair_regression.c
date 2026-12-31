/* Pure bounded two-step pair matcher; does not open sockets or adjust time. */
#include "ptpd.h"
#include "rx_pair_cache.h"
#include <stdio.h>
#include <stdlib.h>

#define CHECK(x) do { if (!(x)) { fprintf(stderr, "FAIL line %d: %s\n", __LINE__, #x); return 1; } } while (0)
static TimeInternal ts(int sec, int ns) { TimeInternal t; t.seconds=sec; t.nanoseconds=ns; return t; }
static RxPairResult submit(RxPairCache *cache, uint16_t seq, enum RxPairPart part,
                           int sec, int ns, int correction_ns, uint64_t now)
{
    TimeInternal stamp=ts(sec,ns), correction=ts(0,correction_ns);
    return rxPairSubmit(cache,seq,part,&stamp,&correction,now);
}

int main(void)
{
    RxPairCache cache;
    RxPairResult r;
    unsigned seq, i, j, normal, complete = 0, reordered = 0;
    const unsigned syncFirst[] = {27737,27743,27744,27745,27747,27749,27751,27753,27755,27757,27761,27763,27765};
    rxPairCacheReset(&cache);
    /* Replay all 40 S/F relative orders from the user's v0.4 RXDIAG.
     * Assume valid parent throughout, unlike the actual initial state change. */
    for (seq=27729; seq<=27768; seq++) {
        uint64_t now = 1000ULL * (seq-27728);
        normal = 0;
        for (j=0; j<sizeof(syncFirst)/sizeof(syncFirst[0]); j++)
            if (seq==syncFirst[j]) normal=1;
        if (normal) {
            CHECK(submit(&cache,(uint16_t)seq,RX_PART_SYNC,100,(int)seq,11,now).status==RX_PAIR_STORED);
            r=submit(&cache,(uint16_t)seq,RX_PART_FOLLOW,99,(int)seq+1,22,now+1);
        } else {
            CHECK(submit(&cache,(uint16_t)seq,RX_PART_FOLLOW,99,(int)seq+1,22,now).status==RX_PAIR_STORED);
            r=submit(&cache,(uint16_t)seq,RX_PART_SYNC,100,(int)seq,11,now+1);
        }
        CHECK(r.status==RX_PAIR_COMPLETE && r.reordered==!normal);
        CHECK(r.pair.seq==seq && r.pair.syncReceive.seconds==100 && r.pair.syncReceive.nanoseconds==(int)seq);
        CHECK(r.pair.followOrigin.seconds==99 && r.pair.followOrigin.nanoseconds==(int)seq+1);
        CHECK(r.pair.syncCorrection.nanoseconds==11 && r.pair.followCorrection.nanoseconds==22);
        CHECK(rxPairPending(&cache)==0);
        complete++; reordered+=r.reordered;
    }
    CHECK(complete==40 && reordered==27);
    printf("PASS: replay 40 received sequence orders from v0.4: 40 completed, 27 reordered\n");

    rxPairCacheReset(&cache);
    CHECK(submit(&cache,10,RX_PART_SYNC,10,101,11,100).status==RX_PAIR_STORED);
    CHECK(submit(&cache,11,RX_PART_FOLLOW,11,202,22,101).status==RX_PAIR_STORED);
    CHECK(submit(&cache,10,RX_PART_SYNC,10,999,99,102).status==RX_PAIR_DUPLICATE);
    r=submit(&cache,10,RX_PART_FOLLOW,10,102,12,103);
    CHECK(r.status==RX_PAIR_COMPLETE && r.pair.syncReceive.nanoseconds==101);
    r=submit(&cache,11,RX_PART_SYNC,11,201,21,104);
    CHECK(r.status==RX_PAIR_COMPLETE && r.reordered && r.pair.followOrigin.nanoseconds==202);
    CHECK(submit(&cache,11,RX_PART_FOLLOW,11,1,1,105).status==RX_PAIR_DUPLICATE);
    CHECK(submit(&cache,10,RX_PART_SYNC,10,1,1,106).status==RX_PAIR_LATE);
    printf("PASS: interleaved sequences, original timestamps, duplicate and late rejection\n");

    rxPairCacheReset(&cache);
    CHECK(submit(&cache,65535,RX_PART_SYNC,1,1,1,100).status==RX_PAIR_STORED);
    CHECK(submit(&cache,65535,RX_PART_FOLLOW,1,2,2,101).status==RX_PAIR_COMPLETE);
    CHECK(submit(&cache,0,RX_PART_FOLLOW,1,3,3,102).status==RX_PAIR_STORED);
    CHECK(submit(&cache,0,RX_PART_SYNC,1,4,4,103).status==RX_PAIR_COMPLETE);
    CHECK(submit(&cache,65535,RX_PART_SYNC,1,5,5,104).status==RX_PAIR_LATE);
    printf("PASS: sequence wrap 65535 -> 0\n");

    rxPairCacheReset(&cache);
    CHECK(submit(&cache,21,RX_PART_SYNC,1,1,1,100).status==RX_PAIR_STORED);
    CHECK(submit(&cache,22,RX_PART_SYNC,1,2,2,101).status==RX_PAIR_STORED);
    r=submit(&cache,22,RX_PART_FOLLOW,1,3,3,102);
    CHECK(r.status==RX_PAIR_COMPLETE && r.superseded==1 && rxPairPending(&cache)==0);
    CHECK(submit(&cache,21,RX_PART_FOLLOW,1,4,4,103).status==RX_PAIR_LATE);
    rxPairCacheReset(&cache);
    CHECK(submit(&cache,21,RX_PART_FOLLOW,1,4,4,104).status==RX_PAIR_STORED);
    CHECK(submit(&cache,21,RX_PART_SYNC,1,5,5,105).status==RX_PAIR_COMPLETE);
    printf("PASS: older incomplete pair cannot update after newer pair; reset permits new session\n");

    rxPairCacheReset(&cache);
    CHECK(submit(&cache,30,RX_PART_FOLLOW,7,1,1,100).status==RX_PAIR_STORED);
    r=submit(&cache,30,RX_PART_SYNC,8,2,2,4100);
    CHECK(r.status==RX_PAIR_STORED && r.expired==1);
    CHECK(rxPairExpire(&cache,8100)==1 && rxPairPending(&cache)==0);
    for(i=0;i<RX_PAIR_CAPACITY;i++)
        CHECK(submit(&cache,(uint16_t)(100+i),RX_PART_SYNC,1,1,1,10000+i).status==RX_PAIR_STORED);
    r=submit(&cache,200,RX_PART_FOLLOW,1,1,1,10100);
    CHECK(r.status==RX_PAIR_STORED && r.evicted==1 && rxPairPending(&cache)==RX_PAIR_CAPACITY);
    r=submit(&cache,200,RX_PART_SYNC,1,2,2,10101);
    CHECK(r.status==RX_PAIR_COMPLETE && r.superseded==RX_PAIR_CAPACITY-1);
    CHECK(rxPairPending(&cache)==0);
    printf("PASS: bounded cache, 4-second expiration, eviction and supersession\n");
    return 0;
}
