// external_message_pump driven by the GLib default main context, the way
// Gecko's widget/gtk nsAppShell runs on Linux.
//
// OnScheduleMessagePumpWork(delay) may be called on any thread. We marshal it
// to the main context with g_main_context_invoke() and keep at most one timer
// pending: a new request replaces the old one. After each CefDoMessageLoopWork
// a 33 ms fallback timer is armed if nothing else is pending (as the header
// recommends). CefDoMessageLoopWork is never re-entered.
#include <glib.h>

#include <algorithm>
#include <atomic>
#include <mutex>
#include <vector>

#include "include/cef_app.h"
#include "spike.h"

namespace pump {
namespace {

constexpr int64_t kMaxDelayMs = 33;

struct ScheduleReq {
  int64_t delay_ms;
  int64_t requested_us;
  bool from_main;
};

guint g_timer = 0;
int64_t g_timer_due_us = 0;    // when the pending timer should fire
int64_t g_timer_req_us = 0;    // when the request that armed it was made
bool g_timer_is_fallback = false;
bool g_in_work = false;
bool g_stopped = false;
GThread* g_main_thread = nullptr;

// Stats.
std::vector<double> g_sched_latency_ms;  // fire time - due time (explicit reqs)
std::vector<double> g_post_latency_ms;   // request -> run, delay<=0 reqs only
std::vector<double> g_work_ms;           // time inside CefDoMessageLoopWork
std::atomic<int64_t> g_req_main{0}, g_req_other{0}, g_req_immediate{0};
int64_t g_fallback_runs = 0, g_explicit_runs = 0, g_reentrant_skips = 0;
int64_t g_first_us = 0;

gboolean OnTimer(gpointer);

void Arm(int64_t delay_ms, int64_t req_us, bool fallback) {
  if (g_stopped) return;
  if (g_timer) {
    g_source_remove(g_timer);
    g_timer = 0;
  }
  delay_ms = std::clamp<int64_t>(delay_ms, 0, kMaxDelayMs);
  g_timer_due_us = req_us + delay_ms * 1000;
  g_timer_req_us = req_us;
  g_timer_is_fallback = fallback;
  // Same priority as Gecko's native event processing (G_PRIORITY_DEFAULT).
  g_timer = g_timeout_add_full(G_PRIORITY_DEFAULT, guint(delay_ms), OnTimer,
                               nullptr, nullptr);
}

void DoWork() {
  if (g_in_work) {
    ++g_reentrant_skips;
    Arm(0, NowUs(), false);
    return;
  }
  g_in_work = true;
  int64_t t0 = NowUs();
  CefDoMessageLoopWork();
  double ms = (NowUs() - t0) / 1000.0;
  g_work_ms.push_back(ms);
  if (ms > 5.0) Log("pump: long CefDoMessageLoopWork %.2f ms", ms);
  g_in_work = false;
  if (!g_timer) Arm(kMaxDelayMs, NowUs(), true);
}

gboolean OnTimer(gpointer) {
  g_timer = 0;
  int64_t now = NowUs();
  if (g_timer_is_fallback) {
    ++g_fallback_runs;
  } else {
    ++g_explicit_runs;
    g_sched_latency_ms.push_back((now - g_timer_due_us) / 1000.0);
    if (g_timer_due_us == g_timer_req_us)
      g_post_latency_ms.push_back((now - g_timer_req_us) / 1000.0);
  }
  DoWork();
  return G_SOURCE_REMOVE;
}

gboolean HandleOnMain(gpointer data) {
  auto* r = static_cast<ScheduleReq*>(data);
  Arm(r->delay_ms, r->requested_us, false);
  delete r;
  return G_SOURCE_REMOVE;
}

gboolean BusyTick(gpointer) {
  if (g_stopped) return G_SOURCE_REMOVE;
  int64_t end = NowUs() + int64_t(g_opts.busy_ms) * 1000;
  while (NowUs() < end) {
  }
  return G_SOURCE_CONTINUE;
}

void Percentiles(const char* name, std::vector<double> v) {
  if (v.empty()) {
    Log("pump %-28s n=0", name);
    return;
  }
  std::sort(v.begin(), v.end());
  auto p = [&](double q) { return v[std::min(v.size() - 1, size_t(q * v.size()))]; };
  double sum = 0;
  for (double x : v) sum += x;
  Log("pump %-28s n=%zu mean=%.3f p50=%.3f p95=%.3f p99=%.3f max=%.3f ms",
      name, v.size(), sum / v.size(), p(0.50), p(0.95), p(0.99), v.back());
}

}  // namespace

void Init() {
  g_main_thread = g_thread_self();
  g_first_us = NowUs();
  if (g_opts.busy_ms > 0) {
    Log("pump: simulating %d ms of main-thread work every 16 ms", g_opts.busy_ms);
    g_timeout_add(16, BusyTick, nullptr);
  }
  Arm(0, NowUs(), false);
}

void OnScheduleWork(int64_t delay_ms) {
  bool main = g_thread_self() == g_main_thread;
  (main ? g_req_main : g_req_other)++;
  if (delay_ms <= 0) g_req_immediate++;
  auto* r = new ScheduleReq{delay_ms, NowUs(), main};
  // Always go through the main context (even from the main thread) so a
  // request made inside CefDoMessageLoopWork never re-enters it.
  if (main)
    g_idle_add_full(G_PRIORITY_DEFAULT, HandleOnMain, r, nullptr);
  else
    g_main_context_invoke_full(nullptr, G_PRIORITY_DEFAULT, HandleOnMain, r,
                               nullptr);
}

void Stop() {
  g_stopped = true;
  if (g_timer) g_source_remove(g_timer);
  g_timer = 0;
}

void PrintStats() {
  double secs = (NowUs() - g_first_us) / 1e6;
  Log("pump stats over %.1f s: schedule requests main-thread=%ld other-thread=%ld "
      "(delay<=0: %ld); runs explicit=%ld fallback=%ld reentrant-skips=%ld; "
      "CefDoMessageLoopWork calls=%zu (%.1f/s)",
      secs, long(g_req_main.load()), long(g_req_other.load()),
      long(g_req_immediate.load()), long(g_explicit_runs), long(g_fallback_runs),
      long(g_reentrant_skips), g_work_ms.size(), g_work_ms.size() / secs);
  Percentiles("timer lateness (due->run)", g_sched_latency_ms);
  Percentiles("immediate req->run", g_post_latency_ms);
  Percentiles("CefDoMessageLoopWork duration", g_work_ms);
  double total = 0;
  for (double x : g_work_ms) total += x;
  Log("pump total time inside CefDoMessageLoopWork: %.1f ms (%.2f%% of wall)",
      total, total / (secs * 10.0));
}

}  // namespace pump
