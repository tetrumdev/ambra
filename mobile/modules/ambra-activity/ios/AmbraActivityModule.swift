import ActivityKit
import BackgroundTasks
import ExpoModulesCore
import UIKit

/// Must match `DownloadActivityAttributes` in targets/downloads, which draws it.
struct DownloadActivityAttributes: ActivityAttributes {
  public struct ContentState: Codable, Hashable {
    var done: Int
    var total: Int
    var title: String?
    var finished: Bool
  }
}

/// Must be listed in app.json's BGTaskSchedulerPermittedIdentifiers.
private let taskIdentifier = "com.tetrum.ambra.remote.downloads"

/**
 One run of downloads: what iOS shows for it, and what keeps the app running through it.

 From iOS 26 both are the system's continued processing task. Before that (or when it's refused) they
 are a Live Activity of our own and the half minute or so iOS gives an app that has just left the
 front. Everything here runs on the main queue.
 */
private final class DownloadRun: @unchecked Sendable {
  static let shared = DownloadRun()

  /// Hears the background time running out; true when the run should go on once the app is back.
  var onExpire: ((Bool) -> Void)?

  private var running = false
  private var done = 0
  private var total = 0
  private var progress = 0.0
  /// Registered once for the app's life: iOS ends an app that registers the same task twice.
  private var registered = false
  /// Handed to the system, which starts it when it can.
  private var submitted = false
  private var task: BGTask?
  private var background = UIBackgroundTaskIdentifier.invalid
  /// Shown for this run already: one the listener swiped away isn't put back.
  private var shown = false

  /// Any left by a run the app didn't live to finish.
  func clearLeftovers() {
    guard #available(iOS 16.2, *), !running else { return }
    dismissActivities(finishedTotal: nil)
  }

  func show(done: Int, total: Int, progress: Double) {
    let moved = !running || done != self.done || total != self.total
    self.done = done
    self.total = total
    self.progress = progress
    if !running {
      running = true
      background = UIApplication.shared.beginBackgroundTask(withName: "downloads") { [weak self] in self?.outOfTime() }
      if #available(iOS 26.0, *) { submitted = submit() }
    }
    if submitted {
      if #available(iOS 26.0, *) { update(task as? BGContinuedProcessingTask, moved: moved) }
    } else if moved, #available(iOS 16.2, *) {
      showActivity()
    }
  }

  /// `finished`: everything is saved, and is said to be for a moment.
  func end(finished: Int?) {
    guard running else { return }
    running = false
    if #available(iOS 26.0, *), submitted {
      if let task = task as? BGContinuedProcessingTask {
        if let finished {
          task.progress.completedUnitCount = task.progress.totalUnitCount
          task.updateTitle("Downloads saved", subtitle: finished == 1 ? "1 song" : "\(finished) songs")
        } else {
          task.updateTitle("Stopped downloading", subtitle: "\(done) of \(total) saved")
        }
        // A failure would stay on the Lock Screen to be dismissed; a pause isn't one.
        task.setTaskCompleted(success: true)
      } else {
        BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: taskIdentifier)
      }
    }
    if #available(iOS 16.2, *) { dismissActivities(finishedTotal: finished) }
    task = nil
    submitted = false
    shown = false
    endBackground()
  }

  private func endBackground() {
    guard background != .invalid else { return }
    UIApplication.shared.endBackgroundTask(background)
    background = .invalid
  }

  /// The half minute is over. The system's own task carries on by itself, when it has started.
  private func outOfTime() {
    if running && task == nil {
      onExpire?(true)
      end(finished: nil)
    }
    endBackground()
  }

  @available(iOS 26.0, *)
  private func submit() -> Bool {
    if !registered {
      registered = BGTaskScheduler.shared.register(forTaskWithIdentifier: taskIdentifier, using: .main) { [weak self] task in
        guard let self, let task = task as? BGContinuedProcessingTask, self.running, self.submitted else {
          task.setTaskCompleted(success: true)
          return
        }
        self.task = task
        // Stopped from the Lock Screen, or taken back by iOS: which isn't said, so it waits for the listener.
        task.expirationHandler = { [weak self] in
          DispatchQueue.main.async {
            guard let self, self.running else { return }
            self.onExpire?(false)
            self.end(finished: nil)
          }
        }
        self.update(task, moved: true)
      }
    }
    guard registered else { return false }
    let request = BGContinuedProcessingTaskRequest(identifier: taskIdentifier, title: "Downloading", subtitle: count)
    do { try BGTaskScheduler.shared.submit(request); return true } catch { return false }
  }

  @available(iOS 26.0, *)
  private func update(_ task: BGContinuedProcessingTask?, moved: Bool) {
    guard let task else { return }
    // Finer than songs: a task that shows no progress for a while is ended.
    task.progress.totalUnitCount = Int64(total) * 1000
    task.progress.completedUnitCount = Int64((Double(done) + progress) * 1000)
    if moved { task.updateTitle("Downloading", subtitle: count) }
  }

  private var count: String { "\(min(done + 1, total)) of \(total)" }

  @available(iOS 16.2, *)
  private func showActivity() {
    let state = DownloadActivityAttributes.ContentState(done: done, total: total, title: nil, finished: false)
    let content = ActivityContent(state: state, staleDate: nil)
    if let current = Activity<DownloadActivityAttributes>.activities.first(where: { $0.activityState == .active }) {
      Task { await current.update(content) }
    } else if !shown, ActivityAuthorizationInfo().areActivitiesEnabled {
      shown = (try? Activity.request(attributes: DownloadActivityAttributes(), content: content, pushType: nil)) != nil
    }
  }

  @available(iOS 16.2, *)
  private func dismissActivities(finishedTotal: Int?) {
    let activities = Activity<DownloadActivityAttributes>.activities
    guard !activities.isEmpty else { return }
    let state = finishedTotal.map { DownloadActivityAttributes.ContentState(done: $0, total: $0, title: nil, finished: true) }
    Task {
      for activity in activities {
        // The check stays a moment, then the island lets go of it.
        if let state { await activity.end(ActivityContent(state: state, staleDate: nil), dismissalPolicy: .after(Date().addingTimeInterval(4))) }
        else { await activity.end(nil, dismissalPolicy: .immediate) }
      }
    }
  }
}

/// Shows downloads outside the app, and keeps them going there.
public class AmbraActivityModule: Module {
  public func definition() -> ModuleDefinition {
    Name("AmbraActivity")
    Events("onExpire")

    OnCreate {
      DispatchQueue.main.async { [weak self] in
        DownloadRun.shared.onExpire = { resumes in self?.sendEvent("onExpire", ["resumes": resumes]) }
        DownloadRun.shared.clearLeftovers()
      }
    }

    AsyncFunction("show") { (done: Int, total: Int, progress: Double) in
      DownloadRun.shared.show(done: done, total: total, progress: progress)
    }.runOnQueue(.main)

    AsyncFunction("finish") { (total: Int) in
      DownloadRun.shared.end(finished: total)
    }.runOnQueue(.main)

    AsyncFunction("end") {
      DownloadRun.shared.end(finished: nil)
    }.runOnQueue(.main)
  }
}
