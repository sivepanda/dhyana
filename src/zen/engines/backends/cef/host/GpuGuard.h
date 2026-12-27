/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#ifndef mozilla_zen_GpuGuard_h
#define mozilla_zen_GpuGuard_h

// Keeps this process and its children off graphics cards that Dhyana doesn't
// use. Shared by Gecko's start-up and dhyana-cef-host, so libc only.
//
// On a machine with two cards, one may be switched off or broken with its
// kernel driver blocked. EGL (libglvnd), Vulkan and VA-API still load every
// installed vendor's library, and NVIDIA's try to load the kernel driver
// themselves (nvidia-modprobe, setuid root). Naming the other vendors'
// libraries keeps them out.

#include <dirent.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/sysmacros.h>
#include <unistd.h>

#include <algorithm>
#include <string>
#include <vector>

namespace dhyana {

// The kernel driver of a DRM node, such as "i915", "amdgpu" or "nvidia". Reads
// the node's number and a link in /sys: it neither opens the node nor wakes
// the card. Empty if the node isn't there.
inline std::string DrmDriver(const char* aNode) {
  struct stat st;
  if (!aNode || !*aNode || stat(aNode, &st) != 0 || !S_ISCHR(st.st_mode)) {
    return "";
  }
  std::string link = "/sys/dev/char/" + std::to_string(major(st.st_rdev)) +
                     ":" + std::to_string(minor(st.st_rdev)) +
                     "/device/driver";
  char target[PATH_MAX];
  ssize_t n = readlink(link.c_str(), target, sizeof target - 1);
  if (n <= 0) {
    return "";
  }
  target[n] = 0;
  const char* slash = strrchr(target, '/');
  return slash ? slash + 1 : target;
}

inline bool IsNvidiaKernelDriverLoaded() {
  return access("/sys/module/nvidia", F_OK) == 0;
}

// The .json files in aDirs that don't name an NVIDIA library, joined by ":".
inline std::string VendorFilesWithoutNvidia(
    const std::vector<std::string>& aDirs) {
  std::vector<std::string> files;
  for (const std::string& dir : aDirs) {
    DIR* d = opendir(dir.c_str());
    if (!d) {
      continue;
    }
    std::vector<std::string> names;
    while (dirent* e = readdir(d)) {
      std::string name = e->d_name;
      if (name.size() > 5 && name.compare(name.size() - 5, 5, ".json") == 0) {
        names.push_back(name);
      }
    }
    closedir(d);
    std::sort(names.begin(), names.end());  // libglvnd's order
    for (const std::string& name : names) {
      std::string path = dir + "/" + name;
      std::string text;
      if (FILE* f = fopen(path.c_str(), "re")) {
        char buf[4096];
        text.assign(buf, fread(buf, 1, sizeof buf, f));
        fclose(f);
      }
      if (!text.empty() && text.find("nvidia") == std::string::npos &&
          name.find("nvidia") == std::string::npos) {
        files.push_back(path);
      }
    }
  }
  std::string joined;
  for (const std::string& f : files) {
    joined += (joined.empty() ? "" : ":") + f;
  }
  return joined;
}

// From here on, this process and the ones it starts don't load NVIDIA's EGL,
// GLX, Vulkan, GBM and VA-API drivers. Before any thread or graphics library.
inline void KeepNvidiaOut() {
  // A path that doesn't exist: better no driver than the wrong one.
  auto name = [](const char* aVar, const std::vector<std::string>& aDirs) {
    std::string files = VendorFilesWithoutNvidia(aDirs);
    setenv(aVar, files.empty() ? "/nonexistent" : files.c_str(), 1);
  };
  name("__EGL_VENDOR_LIBRARY_FILENAMES",
       {"/etc/glvnd/egl_vendor.d", "/usr/share/glvnd/egl_vendor.d",
        "/run/opengl-driver/share/glvnd/egl_vendor.d",
        "/usr/lib/x86_64-linux-gnu/GL/glvnd/egl_vendor.d"});
  name("VK_DRIVER_FILES",
       {"/etc/vulkan/icd.d", "/usr/local/share/vulkan/icd.d",
        "/usr/share/vulkan/icd.d", "/run/opengl-driver/share/vulkan/icd.d",
        "/usr/lib/x86_64-linux-gnu/GL/vulkan/icd.d"});
  unsetenv("__EGL_VENDOR_LIBRARY_DIRS");
  unsetenv("VK_ICD_FILENAMES");
  unsetenv("VK_ADD_DRIVER_FILES");
  setenv("__GLX_VENDOR_LIBRARY_NAME", "mesa", 1);
  // Set by hand on many NVIDIA machines, and wrong for the other card.
  for (const char* var :
       {"GBM_BACKEND", "LIBVA_DRIVER_NAME", "VDPAU_DRIVER"}) {
    const char* value = getenv(var);
    if (value && strstr(value, "nvidia")) {
      unsetenv(var);
    }
  }
  for (const char* var :
       {"__NV_PRIME_RENDER_OFFLOAD", "__NV_PRIME_RENDER_OFFLOAD_PROVIDER",
        "__VK_LAYER_NV_optimus"}) {
    unsetenv(var);
  }
}

// For Gecko's start-up: without the kernel driver NVIDIA's libraries can do
// nothing but try to load it. DHYANA_KEEP_NVIDIA_OUT=1 does it regardless.
inline void KeepNvidiaOutIfUnused() {
  if (!IsNvidiaKernelDriverLoaded() || getenv("DHYANA_KEEP_NVIDIA_OUT")) {
    KeepNvidiaOut();
  }
}

}  // namespace dhyana

#endif  // mozilla_zen_GpuGuard_h
