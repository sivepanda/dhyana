/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// dhanya-cef-helper: CEF's browser_subprocess_path. Chromium launches it for
// its zygote, renderer, GPU and utility processes; the sandbox is set up by
// CEF inside CefExecuteProcess.

#include <unistd.h>

#include "AutofillRenderer.h"
#include "include/cef_app.h"

int main(int argc, char* argv[]) {
  CefMainArgs mainArgs(argc, argv);
  // Renderers run the autofill script; other process types ignore the app's
  // render process handler.
  int exitCode =
      CefExecuteProcess(mainArgs, dhanya::CreateAutofillApp(), nullptr);
  // -1 means this was not started as a CEF subprocess (no --type switch).
  // _exit, not return: running static destructors after CefExecuteProcess
  // tripped the stack protector in the spike (tools/engine-spikes/cef).
  _exit(exitCode >= 0 ? exitCode : 1);
}
