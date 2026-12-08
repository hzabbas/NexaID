#include <jni.h>
#include <pthread.h>
#include <stdlib.h>
#include <unistd.h>
#include <android/log.h>
#include <cstdio>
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
std::string boot_log_path;

void append_boot_log(const char* prefix, const char* line) {
    if (boot_log_path.empty()) return;
    FILE* f = std::fopen(boot_log_path.c_str(), "a");
    if (!f) return;
    std::fprintf(f, "[%s] %s\n", prefix, line);
    std::fclose(f);
}

void redirect_pipe(int fd, int log_level, const char* prefix) {
    char buf[2048];
    ssize_t bytes_read;
    while ((bytes_read = read(fd, buf, sizeof(buf) - 1)) > 0) {
        if (buf[bytes_read - 1] == '\n') {
            --bytes_read;
        }
        buf[bytes_read] = '\0';
        __android_log_write(log_level, LOG_TAG, buf);
        append_boot_log(prefix, buf);
    }
}

void* thread_stdout_fn(void*) {
    redirect_pipe(pipe_stdout[0], ANDROID_LOG_INFO, "OUT");
    return nullptr;
}

void* thread_stderr_fn(void*) {
    redirect_pipe(pipe_stderr[0], ANDROID_LOG_ERROR, "ERR");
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

struct NodeStartPayload {
    std::vector<char> contiguous;
    std::vector<char*> argv;
    int exit_code = 0;
};

void* node_pthread_entry(void* ptr) {
    auto* payload = static_cast<NodeStartPayload*>(ptr);
    payload->exit_code = node::Start(static_cast<int>(payload->argv.size()), payload->argv.data());
    return nullptr;
}
}  // namespace

extern "C" JNIEXPORT jint JNICALL
Java_com_abbashz_nexaid_NodeRuntime_startNodeNative(
    JNIEnv* env,
    jobject /* thiz */,
    jobjectArray arguments,
    jstring homeDir,
    jstring cacheDir,
    jstring sessionDir,
    jstring webDistDir,
    jstring logFilePath,
    jstring sessionKey
) {
    if (logFilePath) {
        const char* utf = env->GetStringUTFChars(logFilePath, nullptr);
        if (utf) {
            boot_log_path = utf;
            setenv("NEXAID_BOOT_LOG", utf, 1);
            env->ReleaseStringUTFChars(logFilePath, utf);
            // Keep the previous run's log so a crash can be inspected after a restart.
            const std::string previous_log = boot_log_path + ".prev";
            FILE* existing = std::fopen(boot_log_path.c_str(), "r");
            if (existing) {
                std::fclose(existing);
                std::rename(boot_log_path.c_str(), previous_log.c_str());
            }
            FILE* f = std::fopen(boot_log_path.c_str(), "w");
            if (f) std::fclose(f);
        }
    }

    if (homeDir) {
        const char* utf = env->GetStringUTFChars(homeDir, nullptr);
        if (utf) {
            setenv("HOME", utf, 1);
            chdir(utf);
            env->ReleaseStringUTFChars(homeDir, utf);
        }
    }

    set_env_jstring(env, "TMPDIR", cacheDir);
    set_env_jstring(env, "TEMP", cacheDir);
    set_env_jstring(env, "TMP", cacheDir);
    setenv("NODE_ENV", "production", 1);
    setenv("HOST", "127.0.0.1", 1);
    setenv("PORT", "4000", 1);
    setenv("CORS_ORIGIN", "http://127.0.0.1:4000,http://localhost:4000", 1);
    setenv("WHATSAPP_RUST_BRIDGE_FORCE_NOSIMD", "1", 1);
    set_env_jstring(env, "SESSION_STORAGE_DIR", sessionDir);
    set_env_jstring(env, "WEB_DIST_DIR", webDistDir);
    // Keystore-protected key for encrypting messenger session files at rest.
    set_env_jstring(env, "BALE_SESSION_KEY", sessionKey);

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

    auto* payload = new NodeStartPayload();
    payload->contiguous.resize(total_bytes);
    payload->argv.resize(count);
    size_t offset = 0;
    for (jsize i = 0; i < count; ++i) {
        payload->argv[i] = payload->contiguous.data() + offset;
        std::memcpy(payload->argv[i], arg_strings[i].c_str(), arg_strings[i].size() + 1);
        offset += arg_strings[i].size() + 1;
    }

    ensure_stdio_redirect();

    // Use an explicit 8 MB stack to avoid Bionic's small default thread stack overflowing V8/WASM
    pthread_t node_thread;
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setstacksize(&attr, 8 * 1024 * 1024);

    if (pthread_create(&node_thread, &attr, node_pthread_entry, payload) != 0) {
        pthread_attr_destroy(&attr);
        const int code = node::Start(static_cast<int>(payload->argv.size()), payload->argv.data());
        delete payload;
        return static_cast<jint>(code);
    }
    pthread_attr_destroy(&attr);
    pthread_join(node_thread, nullptr);

    const int exit_code = payload->exit_code;
    delete payload;
    return static_cast<jint>(exit_code);
}
