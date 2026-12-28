/** 渲染随文字颜色和字号缩放的 TuanTuan 品牌字标。 */
export function BrandWordmark() {
  return (
    <svg width="4.3em" viewBox="0 0 124 24" role="img" fill="currentColor" fillRule="evenodd">
      <title>TuanTuan</title>
      {[2, 62].map(x => (
        <g key={x} transform={`translate(${x} 0) skewX(-10)`}>
          <path d="M0 6Q.6 1 6 1H23Q22 6 17 6H13V18Q13 23 7 23V6Z" />
          <path d="M15 8H20V17Q20 19 22 19Q24.5 19 24.5 16V8H29.5V23H25V21Q23 23.5 20 23.5Q15 23.5 15 18Z" />
          <path d="M42.5 9.5V8H47V23H42.5V21.5Q41 23.5 38 23.5C29 23.5 29 7.5 38 7.5Q41 7.5 42.5 9.5ZM39.5 12C35 12 35 19 39.5 19S44 12 39.5 12Z" />
          <path d="M49 23V8H53.5V10Q55 7.5 58.5 7.5Q63.5 7.5 63.5 13V23H58.5V14Q58.5 12 56.5 12Q54 12 54 15V23Z" />
        </g>
      ))}
    </svg>
  );
}
