#include <jni.h>
#include <pthread.h>
#include <stdlib.h>
#include <unistd.h>
#include <android/log.h>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

#include "node.h"

namespace {
const char* LOG_TAG = "NEXAID-NODE";
int pipe_stdout[2];
int pipe_stderr[2];
pthread_t thread_stdout;
pthread_t thread_stderr;
bool stdio_redirected = false;

void redirect_pipe(int fd, int log_level) {
    char buf[2048];
    ssize_t bytes_read;
    while ((bytes_read = read(fd, buf, sizeof(buf) - 1)) > 0) {
        if (buf[bytes_read - 1] == '\n') {
            --bytes_read;
        }
        buf[bytes_read] = '\0';
        __android_log_write(log_level, LOG_TAG, buf);
    }
}

void* thread_stdout_fn(void*) {
    redirect_pipe(pipe_stdout[0], ANDROID_LOG_INFO);
    return nullptr;
}

void* thread_stderr_fn(void*) {
    redirect_pipe(pipe_stderr[0], ANDROID_LOG_ERROR);
    return nullptr;
}

void ensure_stdio_redirect() {
    if (stdio_redirected) return;
    stdio_redirected = true;

    setvbuf(stdout, nullptr, _IONBF, 0);
    if (pipe(pipe_stdout) == 0) {
        dup2(pipe_stdout[1], STDOUT_FILENO);
        if (pthread_create(&thread_stdout, nullptr, thread_stdout_fn, nullptr) == 0) {
            pthread_detach(thread_stdout);
        }
    }

    setvbuf(stderr, nullptr, _IONBF, 0);
    if (pipe(pipe_stderr) == 0) {
        dup2(pipe_stderr[1], STDERR_FILENO);
        if (pthread_create(&thread_stderr, nullptr, thread_stderr_fn, nullptr) == 0) {
            pthread_detach(thread_stderr);
        }
    }
}

void set_env_jstring(JNIEnv* env, const char* name, jstring value) {
    if (!value) return;
    const char* utf = env->GetStringUTFChars(value, nullptr);
    if (utf) {
        setenv(name, utf, 1);
        env->ReleaseStringUTFChars(value, utf);
    }
}
}  // namespace

extern "C" JNIEXPORT jint JNICALL
Java_com_abbashz_nexaid_NodeRuntime_startNodeNative(
    JNIEnv* env,
    jobject /* thiz */,
    jobjectArray arguments,
    jstring sessionDir,
    jstring webDistDir,
    jstring sessionSecret
) {
    setenv("NODE_ENV", "production", 1);
    setenv("HOST", "127.0.0.1", 1);
    setenv("PORT", "4000", 1);
    setenv("CORS_ORIGIN", "http://127.0.0.1:4000,http://localhost:4000", 1);
    set_env_jstring(env, "SESSION_STORAGE_DIR", sessionDir);
    set_env_jstring(env, "WEB_DIST_DIR", webDistDir);
    set_env_jstring(env, "SESSION_SECRET", sessionSecret);

    const jsize count = env->GetArrayLength(arguments);
    std::vector<std::string> arg_strings;
    arg_strings.reserve(count);

    size_t total_bytes = 0;
    for (jsize i = 0; i < count; ++i) {
        auto j_arg = static_cast<jstring>(env->GetObjectArrayElement(arguments, i));
        const char* utf = env->GetStringUTFChars(j_arg, nullptr);
        std::string s = utf ? utf : "";
        total_bytes += s.size() + 1;
        arg_strings.push_back(std::move(s));
        if (utf) env->ReleaseStringUTFChars(j_arg, utf);
        env->DeleteLocalRef(j_arg);
    }

    // Node.js libuv requires argv strings to live in a single contiguous buffer
    std::vector<char> contiguous(total_bytes);
    std::vector<char*> argv(count);
    size_t offset = 0;
    for (jsize i = 0; i < count; ++i) {
        argv[i] = contiguous.data() + offset;
        std::memcpy(argv[i], arg_strings[i].c_str(), arg_strings[i].size() + 1);
        offset += arg_strings[i].size() + 1;
    }

    ensure_stdio_redirect();
    return static_cast<jint>(node::Start(static_cast<int>(count), argv.data()));
}
