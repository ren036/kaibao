#include <jni.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern char *kaibao_extract(const char *, const char *, void *,
                            int64_t (*)(void *, uint64_t, uint64_t));
extern void kaibao_free(char *);

struct job {
    JNIEnv *env;
    jobject instance;
    jmethodID tick;
};

static int64_t progress(void *ctx, uint64_t done, uint64_t total) {
    struct job *job = ctx;
    JNIEnv *env = job->env;
    jlong result = (*env)->CallLongMethod(env, job->instance, job->tick, (jlong)done, (jlong)total);
    return (*env)->ExceptionCheck(env) ? -1 : result;
}

// JNI string methods use modified UTF-8. Use standard UTF-8 bytes throughout
// so supplementary characters in paths, passwords and metadata round-trip.
static char *utf8(JNIEnv *env, jbyteArray bytes) {
    jsize len = (*env)->GetArrayLength(env, bytes);
    char *data = malloc((size_t)len + 1);
    if (!data) return NULL;
    (*env)->GetByteArrayRegion(env, bytes, 0, len, (jbyte *)data);
    data[len] = 0;
    return data;
}

JNIEXPORT jbyteArray JNICALL
Java_com_ren036_kaibao_Stream_extract(JNIEnv *env, jobject instance, jbyteArray root, jbyteArray json) {
    jclass cls = (*env)->GetObjectClass(env, instance);
    struct job job = {env, instance, (*env)->GetMethodID(env, cls, "tick", "(JJ)J")};
    if (!job.tick) return NULL;
    char *dir = utf8(env, root);
    char *request = utf8(env, json);
    char *result = dir && request && !(*env)->ExceptionCheck(env)
        ? kaibao_extract(dir, request, &job, progress) : NULL;
    free(dir);
    free(request);
    if (!result) return NULL;
    jbyteArray out = NULL;
    size_t len = strlen(result);
    if (len <= INT32_MAX && !(*env)->ExceptionCheck(env)) {
        out = (*env)->NewByteArray(env, (jsize)len);
        if (out) (*env)->SetByteArrayRegion(env, out, 0, (jsize)len, (const jbyte *)result);
    }
    kaibao_free(result);
    return out;
}
