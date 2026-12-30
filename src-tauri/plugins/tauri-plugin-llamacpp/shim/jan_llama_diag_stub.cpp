// Lightweight fallback for llama.cpp checkouts (such as newer branches) where
// tests/test-backend-ops.cpp was refactored into a multi-file directory.
// Keeps real ggml backend enumeration intact so --list-devices and
// --diagnose-devices behave identically.

#include "jan_llama_shim.h"

#include "ggml-backend.h"
#include "nlohmann/json.hpp"

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>

using json = nlohmann::json;

namespace {

char * dup_string(const std::string & s) {
    char * out = static_cast<char *>(std::malloc(s.size() + 1));
    if (out != nullptr) {
        std::memcpy(out, s.c_str(), s.size() + 1);
    }
    return out;
}

void set_err(char * err, size_t err_len, const std::string & msg) {
    if (err == nullptr || err_len == 0) {
        return;
    }
    std::snprintf(err, err_len, "%s", msg.c_str());
}

const char * device_type_str(enum ggml_backend_dev_type type) {
    switch (type) {
        case GGML_BACKEND_DEVICE_TYPE_CPU:
            return "CPU";
        case GGML_BACKEND_DEVICE_TYPE_GPU:
            return "GPU";
        case GGML_BACKEND_DEVICE_TYPE_IGPU:
            return "IGPU";
        case GGML_BACKEND_DEVICE_TYPE_ACCEL:
            return "ACCEL";
        default:
            return "UNKNOWN";
    }
}

}  // namespace

extern "C" {

int jan_llama_diag_run(int                 /*mode*/,
                       const char *        /*backend*/,
                       const char *        /*op_filter*/,
                       const char *        /*params_filter*/,
                       int                 /*workers*/,
                       jan_llama_diag_cb   on_event,
                       void *              user_data,
                       char *              err,
                       size_t              err_len) {
    const std::string msg =
        "backend op diagnostics require single-file tests/test-backend-ops.cpp";
    set_err(err, err_len, msg);
    if (on_event != nullptr) {
        json done = {{"event", "done"}, {"ok", false}, {"error", msg}};
        const std::string line =
            done.dump(-1, ' ', false, json::error_handler_t::replace);
        on_event(line.c_str(), user_data);
    }
    return -1;
}

char * jan_llama_diag_ops_json(void) {
    return dup_string("[]");
}

char * jan_llama_diag_backends_json(void) {
    json arr = json::array();
    try {
        for (size_t i = 0; i < ggml_backend_dev_count(); i++) {
            ggml_backend_dev_t dev = ggml_backend_dev_get(i);
            arr.push_back({
                {"name", ggml_backend_dev_name(dev)},
                {"description", ggml_backend_dev_description(dev)},
                {"type", device_type_str(ggml_backend_dev_type(dev))},
                {"reg", ggml_backend_reg_name(ggml_backend_dev_backend_reg(dev))},
            });
        }
    } catch (...) {
        arr = json::array();
    }
    return dup_string(arr.dump(-1, ' ', false, json::error_handler_t::replace));
}

}  // extern "C"
