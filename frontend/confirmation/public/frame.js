chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  if (message?.target !== "offerpath-frame") return
  const frame = async () => {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio:false, video:{mandatory:{chromeMediaSource:"tab", chromeMediaSourceId:message.streamId}},
    })
    try {
      const video = document.createElement("video")
      video.muted = true
      video.srcObject = stream
      await video.play()
      if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
        await new Promise((resolve, reject) => {
          const ready = () => {clearTimeout(timeout); resolve()}
          const timeout = setTimeout(() => {
            video.removeEventListener("loadeddata", ready)
            reject(new Error("The tab did not provide an image."))
          }, 2500)
          video.addEventListener("loadeddata", ready, {once:true})
        })
      }
      if (!video.videoWidth || !video.videoHeight) throw new Error("The tab did not provide an image.")
      const canvas = document.createElement("canvas")
      const paint = (width, height) => {
        canvas.width = width
        canvas.height = height
        canvas.getContext("2d", {alpha:false}).drawImage(video, 0, 0, width, height)
      }
      const scale = Math.min(1, 1440/video.videoWidth, 1200/video.videoHeight)
      let width = Math.round(video.videoWidth*scale), height = Math.round(video.videoHeight*scale)
      paint(width, height)
      const encode = quality => canvas.toDataURL("image/webp", quality)
      let encoded = encode(.90)
      if (encoded.startsWith("data:image/webp;") && encoded.length > 400_000) encoded = encode(.83)
      while (encoded.length > 1_398_104 && width > 640) {
        width = Math.round(width*.85)
        height = Math.round(height*.85)
        paint(width, height)
        encoded = encode(.83)
      }
      const image = encoded.split(",")[1]
      const mime = encoded.startsWith("data:image/webp;") ? "image/webp" : "image/png"
      if (!image) throw new Error("Could not encode the screenshot.")
      if (image.length > 1_398_104) throw new Error("The screenshot is too large.")
      return {image, mime}
    } finally {for (const track of stream.getTracks()) track.stop()}
  }
  frame().then(respond, error => respond({error:error.message}))
  return true
})
