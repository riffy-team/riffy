const { autoPlay } = require("../build/functions/autoPlay");

// autoPlay("https://open.spotify.com/track/4bMLBGnjAGVFpjAfIkD0UY", "spotify").then(x => {
//     console.log(x)
// })

// autoPlay("https://soundcloud.com/alanwalker/alan-walker-peder-elias-putri-ariani-who-i-am", "sound-cloud").then(x => {
//     console.log(x)
// })

autoPlay(
  "https://music.apple.com/us/song/believers/1565810664",
  "apple-music",
).then((x) => {
  console.log(x);
});
