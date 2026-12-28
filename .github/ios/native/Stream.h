#pragma once
#include <stdint.h>
#include <os/proc.h>
#ifdef __OBJC__
#import "KBVideo.h"
#endif

typedef int64_t (*KBProgress)(void * _Nonnull, uint64_t, uint64_t);
char * _Nonnull kaibao_extract(const char * _Nonnull root, const char * _Nonnull request,
                               void * _Nonnull context, KBProgress _Nonnull progress);
void kaibao_free(char * _Nonnull result);

static inline int kb_low_memory(void) {
    size_t remaining = os_proc_available_memory();
    return remaining != 0 && remaining < 64 * 1024 * 1024;
}
