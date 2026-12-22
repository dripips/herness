package app.herness.herness_mobile

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.Build
import android.os.Handler
import android.os.Looper
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.EventChannel
import java.net.Inet4Address
import java.util.ArrayDeque

class MainActivity : FlutterActivity() {
    private var channel: EventChannel? = null
    private var discovery: HernessDiscovery? = null

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        val nsd = getSystemService(Context.NSD_SERVICE) as NsdManager
        discovery = HernessDiscovery(nsd)
        channel = EventChannel(flutterEngine.dartExecutor.binaryMessenger, "app.herness/lan")
        channel?.setStreamHandler(discovery)
    }

    override fun cleanUpFlutterEngine(flutterEngine: FlutterEngine) {
        discovery?.onCancel(null)
        channel?.setStreamHandler(null)
        discovery = null
        channel = null
        super.cleanUpFlutterEngine(flutterEngine)
    }
}

private class HernessDiscovery(private val nsd: NsdManager) : EventChannel.StreamHandler {
    private val ui = Handler(Looper.getMainLooper())
    private var scan: Scan? = null

    override fun onListen(arguments: Any?, events: EventChannel.EventSink) {
        onCancel(null)
        val names = (arguments as? List<*>)?.filterIsInstance<String>()?.toSet().orEmpty()
        if (names.isEmpty()) return
        val listener = Scan(names, events)
        scan = listener
        try {
            nsd.discoverServices("_herness._tcp.", NsdManager.PROTOCOL_DNS_SD, listener)
        } catch (_: RuntimeException) {
            listener.failed()
        }
    }

    override fun onCancel(arguments: Any?) {
        val old = scan ?: return
        scan = null
        runCatching { nsd.stopServiceDiscovery(old) }
    }

    private inner class Scan(
        val names: Set<String>,
        val events: EventChannel.EventSink,
    ) : NsdManager.DiscoveryListener {
        private val found = mutableMapOf<String, NsdServiceInfo>()
        private val queue = ArrayDeque<NsdServiceInfo>()
        private var resolving = false

        fun failed() {
            if (scan !== this) return
            events.error("lan", "Network service discovery unavailable", null)
            onCancel(null)
        }

        override fun onStartDiscoveryFailed(type: String, code: Int) { ui.post { failed() } }
        override fun onStopDiscoveryFailed(type: String, code: Int) { ui.post { failed() } }
        override fun onDiscoveryStarted(type: String) {}
        override fun onDiscoveryStopped(type: String) { ui.post { failed() } }

        override fun onServiceFound(info: NsdServiceInfo) {
            ui.post {
                val name = info.serviceName.lowercase()
                if (scan !== this || name !in names || found.containsKey(name)) return@post
                found[name] = info
                queue.add(info)
                next()
            }
        }

        override fun onServiceLost(info: NsdServiceInfo) {
            ui.post {
                val name = info.serviceName.lowercase()
                if (scan !== this || found.remove(name) == null) return@post
                events.success(mapOf("name" to name, "host" to "", "port" to 0, "removed" to true))
            }
        }

        // Older versions allow only one resolveService job at a time.
        @Suppress("DEPRECATION")
        private fun next() {
            if (scan !== this || resolving) return
            val info = queue.poll() ?: return
            val name = info.serviceName.lowercase()
            if (found[name] !== info) return next()
            resolving = true
            fun finish(result: NsdServiceInfo?) {
                ui.post {
                    if (scan !== this) return@post
                    resolving = false
                    if (found[name] === info) {
                        if (result == null) {
                            ui.postDelayed({
                                if (scan === this && found[name] === info) {
                                    queue.add(info)
                                    next()
                                }
                            }, 8000)
                        } else {
                            val addresses = if (Build.VERSION.SDK_INT >= 34) result.hostAddresses
                                else listOfNotNull(result.host)
                            for (address in addresses.filterIsInstance<Inet4Address>()) {
                                events.success(mapOf(
                                    "name" to name,
                                    "host" to address.hostAddress,
                                    "port" to result.port,
                                ))
                            }
                        }
                    }
                    next()
                }
            }
            try {
                nsd.resolveService(info, object : NsdManager.ResolveListener {
                    override fun onResolveFailed(service: NsdServiceInfo, code: Int) = finish(null)
                    override fun onServiceResolved(service: NsdServiceInfo) = finish(service)
                })
            } catch (_: RuntimeException) {
                finish(null)
            }
        }
    }
}
