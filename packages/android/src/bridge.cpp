#include <jni.h>
#include <node.h>
#include <cstring>
#include <vector>

// libuv expects a contiguous writable argv. Node owns this thread until
// serve finishes its shutdown. Never initialize Node twice in one process.
extern "C" JNIEXPORT jint JNICALL
Java_com_jamezrin_lurkloot_EngineService_runNode(JNIEnv* env, jclass, jstring script) {
    const char* path = env->GetStringUTFChars(script, nullptr);
    if (!path) return 1;
    std::vector<char> args(5 + std::strlen(path) + 1);
    std::memcpy(args.data(), "node", 5);
    std::strcpy(args.data() + 5, path);
    env->ReleaseStringUTFChars(script, path);
    char* argv[] = {args.data(), args.data() + 5, nullptr};
    return node::Start(2, argv);
}
