#include <dlfcn.h>
#include <stddef.h>

typedef void (*napi_module_register_fn)(void *mod);

__attribute__((visibility("default")))
void qq_magic_napi_register(void *mod) {
    static napi_module_register_fn register_fn = NULL;
    if (!register_fn) {
        register_fn = (napi_module_register_fn)dlsym(RTLD_DEFAULT, "napi_module_register");
    }
    if (register_fn) {
        register_fn(mod);
    }
}
