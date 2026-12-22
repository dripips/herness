import 'client.dart';

/// Navigation-only, in-memory cache. Never written to Relay or secure storage.
/// A project key is unique only within a particular paired device session.
typedef _Scope = ({
  String relay,
  String login,
  String device,
  String session,
  String project,
  String access,
  bool forge,
});
typedef SavedView = ({Json data, String revision, int savedAt, double? offset});

class ProjectMemory {
  static final _stores = Expando<_Views>();
  final _Scope _scope;
  ProjectMemory._(this._scope);
  final _views = <String?, SavedView>{};
  bool _revoked = false;

  static ProjectMemory open(Companion client, String device, String project) {
    final store = _stores[client] ??= _Views(client);
    final grant = client.grant(device, project);
    final scope = (
      relay: client.address,
      login: client.relay.loginName,
      device: device,
      session: word(client.peer(device)?['session']),
      project: project,
      access: word(grant?['access']),
      forge: grant?['forge'] == true,
    );
    final memory = store.projects.remove(scope) ?? ProjectMemory._(scope);
    store.projects[scope] = memory;
    while (store.projects.length > 8) {
      store.projects.remove(store.projects.keys.first)!._discard();
    }
    return memory;
  }

  bool allowed(Companion client) {
    final peer = client.peer(_scope.device),
        grant = client.grant(_scope.device, _scope.project);
    return !_revoked &&
        (!client.signInRequired || client.local(_scope.device)) &&
        client.address == _scope.relay &&
        client.relay.loginName == _scope.login &&
        peer != null &&
        word(peer['session']) == _scope.session &&
        grant != null &&
        grant['access'] == _scope.access &&
        (grant['forge'] == true) == _scope.forge;
  }

  void _discard() {
    _revoked = true;
    _views.clear();
  }

  SavedView? get(String? task) {
    final view = _views[task];
    return view != null && fresh(view.savedAt, 120000) ? view : null;
  }

  void forget(String? task) => _views.remove(task);

  void save(String? task, Json data, String revision, {double? offset}) {
    if (_revoked) return;
    _views.remove(task);
    _views[task] = (
      data: data,
      revision: revision,
      savedAt: now(),
      offset: offset,
    );
    while (_views.length > 7) {
      _views.remove(_views.keys.firstWhere((k) => k != null));
    }
  }

  void position(String? task, double? offset) {
    final old = _views[task];
    if (old != null) {
      _views[task] = (
        data: old.data,
        revision: old.revision,
        savedAt: old.savedAt,
        offset: offset,
      );
    }
  }
}

class _Views {
  final projects = <_Scope, ProjectMemory>{};
  _Views(Companion client) {
    client.addListener(() {
      projects.removeWhere((_, memory) {
        if (!memory.allowed(client)) {
          memory._discard();
          return true;
        }
        // Never revive an old snapshot after a device went offline.
        if (!client.online(memory._scope.device)) memory._views.clear();
        return false;
      });
    });
  }
}
